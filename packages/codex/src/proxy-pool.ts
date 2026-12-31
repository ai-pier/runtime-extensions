import { createHash } from 'node:crypto';
import {
  nativeProviderId,
  PierError,
  type ProviderProfile,
  type ReplyModels,
  type ResolvedProvider,
  type SessionProviderResolver,
} from '@ai-pier/core';
import {
  buildProxyCatalogContext,
  hasConfigModelContextWindow,
  prepareProxyLaunch,
  readProviderRemoteCompaction,
  shouldEmitFallbackCatalogWithoutBundled,
  type CodexHybridCatalogBlueprint,
} from './model-catalog.ts';
import { connectCodex, type CodexRpc } from './transport.ts';

const MAX_TRACKED_PROXY_MODELS = 64;
export const MAX_TRACKED_THREAD_OWNERS = 2048;
const DEFAULT_DRAIN_CHECK_INTERVAL_MS = 1_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function closedThreadIdFromFrame(frame: unknown): string | undefined {
  const rec = asRecord(frame);
  if (!rec || typeof rec.method !== 'string') return undefined;
  const params = asRecord(rec.params);
  if (!params) return undefined;
  const isClosed =
    rec.method === 'thread/closed' ||
    (rec.method === 'thread/status/changed' && asRecord(params.status)?.type === 'notLoaded');
  if (!isClosed) return undefined;
  if (typeof params.threadId === 'string' && params.threadId) return params.threadId;
  if (typeof params.conversationId === 'string' && params.conversationId) {
    return params.conversationId;
  }
  const threadObj = asRecord(params.thread);
  return typeof threadObj?.id === 'string' && threadObj.id ? threadObj.id : undefined;
}

export interface ProxyPoolEntry {
  readonly providerId: string;
  readonly configFingerprint: string;
  readonly catalogFingerprint: string;
  rpc: Promise<CodexRpc>;
  resolvedRpc?: CodexRpc;
  stopObserving?: () => void;
  stopLifecycle?: () => void;
  release: () => Promise<void>;
  readonly usesChildProcess: boolean;
  readonly catalogSlugs?: ReadonlySet<string>;
  readonly contextWindows?: ReadonlyMap<string, number>;
  contextWindowPolluted: boolean;
  retired: boolean;
  closing: boolean;
  drainTimer?: ReturnType<typeof setTimeout>;
}

export interface OpenedProxyTarget {
  entry: ProxyPoolEntry;
  rpc: CodexRpc;
  providerId: string;
  profile: ProviderProfile;
  contextWindows?: ReadonlyMap<string, number>;
  contextWindowPolluted: boolean;
}

export interface CodexProxyPoolOptions {
  home: string;
  executable: string;
  experimentalApi: boolean;
  providers?: SessionProviderResolver;
  injectedRpc?: CodexRpc;
  proxyRpc?: (resolved: ResolvedProvider) => Promise<CodexRpc> | CodexRpc;
  isRpcIdle: (rpc: CodexRpc) => Promise<boolean>;
  onConnected: (rpc: CodexRpc) => void;
  hasListeners: () => boolean;
  attachObserver: (rpc: CodexRpc) => () => void;
  drainCheckIntervalMs?: number;
}

export interface CodexProxyPool {
  open(providerId: string, requestedModel?: string): Promise<OpenedProxyTarget | undefined>;
  rememberThread(nativeId: string, entry: ProxyPoolEntry): void;
  forgetThread(nativeId: string, rpc?: CodexRpc): void;
  trackedThreadCount(): number;
  entryForThread(nativeId: string, providerId: string | undefined): ProxyPoolEntry | undefined;
  entryForRpc(providerId: string | undefined, rpc: CodexRpc): ProxyPoolEntry | undefined;
  ownsRpc(providerId: string | undefined, rpc: CodexRpc): Promise<boolean>;
  allEntries(): ProxyPoolEntry[];
  attachObservers(): void;
  detachObservers(): void;
  close(): Promise<void>;
}

const disconnectedError = () =>
  new PierError('codex_disconnected', 'Codex adapter is closed.', 503);

const configFingerprintOf = (resolved: ResolvedProvider, remoteCompaction?: 'v2') =>
  createHash('sha256')
    .update(
      JSON.stringify([
        resolved.profile.id,
        resolved.profile.baseUrl,
        resolved.profile.defaultModel?.trim() ?? '',
        resolved.profile.publicHeaders,
        resolved.apiKey ?? '',
        remoteCompaction ?? '',
      ]),
    )
    .digest('hex');

const toTarget = (
  entry: ProxyPoolEntry,
  rpc: CodexRpc,
  profile: ProviderProfile,
): OpenedProxyTarget => ({
  entry,
  rpc,
  providerId: profile.id,
  profile,
  contextWindows: entry.contextWindows,
  contextWindowPolluted: entry.contextWindowPolluted,
});

export function isProxyEntryModelCovered(
  entry: Pick<ProxyPoolEntry, 'catalogSlugs' | 'usesChildProcess'>,
  model: string | undefined,
): boolean {
  const trimmed = model?.trim();
  if (!trimmed) return true;
  if (!entry.usesChildProcess) return true;
  if (entry.catalogSlugs) return entry.catalogSlugs.has(trimmed);
  return !shouldEmitFallbackCatalogWithoutBundled([{ id: trimmed }]);
}

export function createCodexProxyPool(options: CodexProxyPoolOptions): CodexProxyPool {
  const drainIntervalMs = Math.max(
    10,
    options.drainCheckIntervalMs ?? DEFAULT_DRAIN_CHECK_INTERVAL_MS,
  );
  const active = new Map<string, ProxyPoolEntry>();
  const retired = new Set<ProxyPoolEntry>();
  const threadOwners = new Map<string, ProxyPoolEntry>();
  const providerLocks = new Map<string, Promise<void>>();
  const requestedModels = new Map<string, Set<string>>();
  const lastProviderCatalogs = new Map<string, ReplyModels>();
  let closed = false;

  function rememberModel(providerId: string, model: string | undefined) {
    const trimmed = model?.trim();
    if (!trimmed) return;
    let known = requestedModels.get(providerId);
    if (!known) requestedModels.set(providerId, (known = new Set()));
    if (known.has(trimmed)) return;
    if (known.size >= MAX_TRACKED_PROXY_MODELS) {
      const oldest = known.values().next().value;
      if (oldest !== undefined) known.delete(oldest);
    }
    known.add(trimmed);
  }

  function entriesFor(providerId: string): ProxyPoolEntry[] {
    const current = active.get(providerId);
    return [
      ...(current && !current.closing ? [current] : []),
      ...[...retired].filter((e) => !e.closing && e.providerId === providerId),
    ];
  }

  async function closeEntry(entry: ProxyPoolEntry): Promise<void> {
    if (entry.closing) return;
    entry.closing = true;
    if (entry.drainTimer) clearTimeout(entry.drainTimer);
    entry.drainTimer = undefined;
    if (active.get(entry.providerId) === entry) active.delete(entry.providerId);
    retired.delete(entry);
    for (const [threadId, owner] of threadOwners) {
      if (owner === entry) threadOwners.delete(threadId);
    }
    entry.stopLifecycle?.();
    entry.stopLifecycle = undefined;
    entry.stopObserving?.();
    entry.stopObserving = undefined;
    try {
      await (entry.resolvedRpc ?? (await entry.rpc))?.close?.();
    } catch {
      /* Ignore already-closed proxy connections. */
    } finally {
      await entry.release();
    }
  }

  const isEntryIdle = (entry: ProxyPoolEntry): Promise<boolean> =>
    entry.closing
      ? Promise.resolve(true)
      : entry.resolvedRpc
        ? options.isRpcIdle(entry.resolvedRpc)
        : Promise.resolve(false);

  function scheduleDrain(entry: ProxyPoolEntry) {
    if (entry.closing || !retired.has(entry)) return;
    entry.drainTimer = setTimeout(() => {
      entry.drainTimer = undefined;
      void isEntryIdle(entry)
        .then((idle) => {
          if (entry.closing || !retired.has(entry)) return;
          return idle ? closeEntry(entry) : scheduleDrain(entry);
        })
        .catch(() => !entry.closing && retired.has(entry) && scheduleDrain(entry));
    }, drainIntervalMs);
    entry.drainTimer.unref?.();
  }

  async function retireOrClose(entry: ProxyPoolEntry): Promise<void> {
    if (active.get(entry.providerId) === entry) active.delete(entry.providerId);
    if (entry.closing) return;
    if (await isEntryIdle(entry)) return closeEntry(entry);
    entry.retired = true;
    retired.add(entry);
    scheduleDrain(entry);
  }

  async function withProviderLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = providerLocks.get(lockKey) ?? Promise.resolve();
    let unlock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const tail = prev.catch(() => {}).then(() => gate);
    providerLocks.set(lockKey, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      unlock();
      if (providerLocks.get(lockKey) === tail) providerLocks.delete(lockKey);
    }
  }

  async function reuseEntry(
    entry: ProxyPoolEntry,
    resolved: ResolvedProvider,
    usesChildProcess: boolean,
  ): Promise<OpenedProxyTarget> {
    await resolved.release?.();
    if (usesChildProcess) {
      entry.contextWindowPolluted = await hasConfigModelContextWindow(options.home);
    }
    const rpc = await entry.rpc;
    if (closed) throw disconnectedError();
    if (options.hasListeners() && !entry.stopObserving) {
      entry.stopObserving = options.attachObserver(rpc);
    }
    return toTarget(entry, rpc, resolved.profile);
  }

  async function openLocked(
    providerId: string,
    requestedModel?: string,
  ): Promise<OpenedProxyTarget | undefined> {
    if (closed) throw disconnectedError();
    if (!options.providers) {
      throw new PierError('provider_unavailable', '当前 Codex 来源未配置模型通道管理器。', 409);
    }
    const resolved = await options.providers.resolve(providerId, ['openai-responses']);
    if (closed) {
      await resolved.release?.();
      throw disconnectedError();
    }
    if (resolved.profile.mode === 'native') {
      await resolved.release?.();
      return undefined;
    }

    const reqModel = requestedModel?.trim() || undefined;
    rememberModel(resolved.profile.id, reqModel);
    const remoteCompaction = readProviderRemoteCompaction(resolved.profile);
    const usesChildProcess = !options.proxyRpc && !options.injectedRpc;
    const configFingerprint = configFingerprintOf(resolved, remoteCompaction);
    const existing = active.get(resolved.profile.id);
    const sameConfig = Boolean(
      existing && !existing.closing && existing.configFingerprint === configFingerprint,
    );
    const reqCovered = Boolean(existing && isProxyEntryModelCovered(existing, reqModel));
    if (sameConfig && existing && (!usesChildProcess || reqCovered)) {
      return reuseEntry(existing, resolved, usesChildProcess);
    }

    const launchModel = resolved.profile.defaultModel?.trim() || 'gpt-5.4';
    let blueprint: CodexHybridCatalogBlueprint | undefined;
    let contextWindowPolluted = false;
    if (usesChildProcess) {
      const ctx = await buildProxyCatalogContext({
        executable: options.executable,
        home: options.home,
        resolved,
        requestedModel: reqModel,
        extraModels: [...(requestedModels.get(resolved.profile.id) ?? [])],
        fetchModels: options.providers.models
          ? () =>
              options.providers!.models!(resolved.profile.id, {
                currentModel: reqModel ?? resolved.profile.defaultModel?.trim(),
              })
          : undefined,
        fallbackCatalog: lastProviderCatalogs.get(resolved.profile.id),
      });
      if (ctx.liveCatalog) lastProviderCatalogs.set(resolved.profile.id, ctx.liveCatalog);
      blueprint = ctx.blueprint;
      contextWindowPolluted = ctx.contextWindowPolluted;
    }

    const catalogFingerprint = blueprint?.fingerprint ?? '';
    if (sameConfig && existing && existing.catalogFingerprint === catalogFingerprint) {
      return reuseEntry(existing, resolved, usesChildProcess);
    }
    if (closed) {
      await resolved.release?.();
      throw disconnectedError();
    }

    const { clientArgs, childOnlyEnv, writtenCatalog, releaseAll } = await prepareProxyLaunch({
      resolved,
      launchModel,
      remoteCompaction,
      blueprint,
    });
    if (closed) {
      await releaseAll();
      throw disconnectedError();
    }
    if (existing) await retireOrClose(existing);

    const entry: ProxyPoolEntry = {
      providerId: resolved.profile.id,
      configFingerprint,
      catalogFingerprint,
      release: releaseAll,
      usesChildProcess,
      catalogSlugs: writtenCatalog?.slugs,
      contextWindows: writtenCatalog?.contextWindows,
      contextWindowPolluted,
      retired: false,
      closing: false,
      rpc: Promise.resolve(undefined as unknown as CodexRpc),
    };
    const nextRpc = options.proxyRpc
      ? Promise.resolve(options.proxyRpc(resolved))
      : options.injectedRpc
        ? Promise.resolve(options.injectedRpc)
        : connectCodex(
            {
              home: options.home,
              executable: options.executable,
              experimentalApi: options.experimentalApi,
              endpoint: undefined,
              forceStdio: true,
              extraArgs: clientArgs,
              extraEnv: childOnlyEnv,
            },
            () => void closeEntry(entry),
          );
    entry.rpc = nextRpc;
    active.set(resolved.profile.id, entry);
    try {
      const rpc = await nextRpc;
      entry.resolvedRpc = rpc;
      if (closed) throw disconnectedError();
      if (rpc.observe) {
        entry.stopLifecycle = rpc.observe((frame) => {
          if (frame === null) {
            for (const [threadId, owner] of threadOwners) {
              if (owner === entry) threadOwners.delete(threadId);
            }
            return;
          }
          const closedId = closedThreadIdFromFrame(frame);
          if (closedId && threadOwners.get(closedId) === entry) {
            threadOwners.delete(closedId);
          }
        });
      }
      options.onConnected(rpc);
      if (options.hasListeners() && !entry.stopObserving) {
        entry.stopObserving = options.attachObserver(rpc);
      }
      return toTarget(entry, rpc, resolved.profile);
    } catch (error) {
      await closeEntry(entry);
      throw error;
    }
  }

  return {
    open: (providerId, requestedModel) =>
      withProviderLock(providerId, () => openLocked(providerId, requestedModel)),
    rememberThread: (nativeId, entry) => {
      if (entry.closing) return;
      threadOwners.delete(nativeId);
      threadOwners.set(nativeId, entry);
      while (threadOwners.size > MAX_TRACKED_THREAD_OWNERS) {
        const oldest = threadOwners.keys().next().value;
        if (oldest === undefined) break;
        threadOwners.delete(oldest);
      }
    },
    forgetThread: (nativeId, rpc) => {
      const owned = threadOwners.get(nativeId);
      if (!owned) return;
      if (rpc && owned.resolvedRpc !== rpc) return;
      threadOwners.delete(nativeId);
    },
    trackedThreadCount: () => threadOwners.size,
    entryForThread(nativeId, providerId) {
      const owned = threadOwners.get(nativeId);
      if (owned && !owned.closing) return owned;
      return providerId && providerId !== nativeProviderId ? entriesFor(providerId)[0] : undefined;
    },
    entryForRpc: (providerId, rpc) =>
      providerId && providerId !== nativeProviderId
        ? entriesFor(providerId).find((entry) => entry.resolvedRpc === rpc)
        : undefined,
    async ownsRpc(providerId, rpc) {
      if (!providerId || providerId === nativeProviderId) return false;
      for (const candidate of entriesFor(providerId)) {
        if (candidate.resolvedRpc === rpc) return true;
        try {
          if ((await candidate.rpc) === rpc) return true;
        } catch {
          continue;
        }
      }
      return false;
    },
    allEntries: () => [...active.values(), ...retired],
    attachObservers() {
      for (const entry of [...active.values(), ...retired]) {
        if (entry.closing || entry.stopObserving) continue;
        void entry.rpc
          .then((rpc) => {
            if (!closed && !entry.closing && options.hasListeners() && !entry.stopObserving) {
              entry.stopObserving = options.attachObserver(rpc);
            }
          })
          .catch(() => {});
      }
    },
    detachObservers() {
      for (const entry of [...active.values(), ...retired]) {
        entry.stopObserving?.();
        entry.stopObserving = undefined;
      }
    },
    async close() {
      closed = true;
      await Promise.allSettled([...providerLocks.values()]);
      requestedModels.clear();
      lastProviderCatalogs.clear();
      threadOwners.clear();
      await Promise.all([...new Set([...active.values(), ...retired])].map(closeEntry));
    },
  };
}

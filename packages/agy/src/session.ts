import { channel } from 'node:diagnostics_channel';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  PierError,
  type Message,
  type NativeChange,
  type NativeSession,
  type NativeStreamUpdate,
  type PierMcpAccess,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
  type SessionMcpProvider,
} from '@ai-pier/core';
import { type PendingAgyApproval } from './approvals.ts';
import {
  agyPermissionModes,
  type AcpSessionInitResult,
  type AcpSessionUpdate,
} from './protocol.ts';
import { type AgyQuestion } from './questions.ts';
import { type AgyRpc, type ConnectAgyOptions } from './transport.ts';

export const diagnostics = channel('ai-pier.agy.observation');
export interface AgyOptions {
  providers?: import('@ai-pier/core').SessionProviderResolver;
  quotaScope?: (accountIdentity?: string) => import('@ai-pier/core').LocalQuotaScope;
  quotaCommand?: import('./cli-quota.ts').AgyQuotaCommand;
  quotaModelGroups?: Readonly<Record<string, readonly string[]>>;
  profile?: string;
  executable?: string;
  env?: NodeJS.ProcessEnv;
  rpc?: AgyRpc;
  connectRpc?: (options: ConnectAgyOptions, onClose?: () => void) => Promise<AgyRpc>;
  mcp?: SessionMcpProvider;
  listModels?: () => Promise<ReplyModels>;
  checkWriters?: (profile: string, nativeIds: readonly string[]) => Promise<Set<string>>;
  watchFiles?: boolean;
  observeFiles?: (profile: string, publish: (change: NativeChange) => void) => Promise<() => void>;
  /** Maximum session opens (`new`/`fork`/`resume`/`load`) per transport before graceful rotation. Defaults to 12. */
  maxSessionsPerTransport?: number;
  /** Idle timeout (ms) before recycling a transport that opened at least one session. Defaults to 5 minutes. */
  idleTransportTimeoutMs?: number;
}

export interface StreamedAssistantSegment {
  messageId: string;
  sourceMessageId: string;
  text: string;
  textHash?: string;
}

interface SubmittedSteer {
  requestId?: string;
  text: string;
  hasImages: boolean;
  updateOffset: number;
}

export interface SubmittedTurn {
  baseTurnCount: number;
  localBaseAnchored: boolean;
  requestId?: string;
  userTextHash: string;
  hasUserImages: boolean;
  steers: SubmittedSteer[];
  segments: StreamedAssistantSegment[];
}

interface ActiveStream {
  rawKey: string;
  messageId: string;
  sourceMessageId: string;
}

export interface ActiveTurn {
  turnId: string;
  rpc: AgyRpc;
  promptOwner: number;
  steerQueue: Promise<void>;
  handoff?: {
    bufferedUpdates: AcpSessionUpdate[];
    finishPrevious?: () => Promise<void>;
  };
  questions: Map<string | number, AgyQuestion>;
  requestId?: string;
  userText: string;
  userImages: readonly ReplyImage[];
  baseTurnCount: number;
  localBaseAnchored: boolean;
  steers: SubmittedSteer[];
  startedAt: string;
  onStream?: (update: NativeStreamUpdate) => void;
  activeStream?: ActiveStream;
  closedStreams: Set<string>;
  streamSegmentSeq: number;
  submittedTurn?: SubmittedTurn;
  streamedById: Map<string, StreamedAssistantSegment>;
  liveAccumulated: Map<string, string>;
  livePhases: Map<string, Message['phase']>;
  liveChanged: Set<string>;
  liveSegmentIndex: number;
  seenToolCallIds: Set<string>;
  liveTimer?: NodeJS.Timeout;
  liveUpdates: AcpSessionUpdate[];
  admitted: boolean;
  admitResolve?: (turnId?: string) => void;
  admitReject?: (error: unknown) => void;
}

export interface ManagedPendingApproval extends PendingAgyApproval {
  /**
   * The exact ACP transport that emitted this request. The request id is only
   * answerable on that connection; a replacement RPC must never answer it.
   */
  rpc: AgyRpc;
}

export interface ManagedSession {
  nativeId: string;
  cwd: string;
  title: string;
  updatedAt: string;
  lastAccessedAt: number;
  loaded: boolean;
  forked?: boolean;
  skipPermissions?: boolean;
  /** Whether the currently loaded `rpc` belongs to the `--dangerously-skip-permissions` transport. */
  rpcBypass?: boolean;
  /** Unload the loaded bypass session as soon as the active turn settles after a downgrade. */
  unloadAfterTurn?: boolean;
  preferredMode?: string;
  rpc?: AgyRpc;
  mcpAccess?: PierMcpAccess;
  currentSettings?: ReplySettings;
  lastConfigOptions?: AcpSessionInitResult['configOptions'];
  activeTurn?: ActiveTurn;
  pendingApprovals: Map<string, ManagedPendingApproval>;
  /** Timestamp of the last approval converged away because its transport died. */
  staleApprovalAt?: string;
  submittedTurns: Map<number, SubmittedTurn>;
  terminalOverrides: Map<string, 'failed' | 'interrupted'>;
  terminalFailureNotices: Map<string, Message>;
  idleTimer?: NodeJS.Timeout;
}

/**
 * Drop permission requests whose owning transport can no longer answer them.
 * Returns the stale marker timestamp when at least one request was converged.
 */
export function reconcilePendingApprovals(
  entry: ManagedSession,
  now: string = new Date().toISOString(),
): string | undefined {
  let pruned = false;
  for (const [key, pending] of entry.pendingApprovals) {
    if (pending.rpc.closed === true || typeof pending.rpc.respond !== 'function') {
      entry.pendingApprovals.delete(key);
      pruned = true;
    }
  }
  if (pruned) entry.staleApprovalAt = now;
  return pruned ? entry.staleApprovalAt : undefined;
}

export async function originalDirectory(cwd: string): Promise<string | undefined> {
  if (!isAbsolute(cwd)) return undefined;
  try {
    const canonical = await realpath(cwd);
    if ((await stat(canonical)).isDirectory()) return canonical;
  } catch (error) {
    if (
      !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    ) {
      throw error;
    }
  }
  return undefined;
}

/**
 * Distinct from directory existence: verifies write + traverse access so
 * read-only workspaces fail closed for writable Fork advertisement/execution.
 */
export async function writableDirectory(cwd: string): Promise<string | undefined> {
  const canonical = await originalDirectory(cwd);
  if (!canonical) return undefined;
  try {
    await access(canonical, constants.W_OK | constants.X_OK);
    return canonical;
  } catch (error) {
    if (
      !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    ) {
      throw error;
    }
  }
  return undefined;
}

export function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function validateModeId(modeId?: string) {
  if (!modeId) return;
  if (!agyPermissionModes.some((mode) => mode.id === modeId)) {
    throw new PierError('permission_mode_unavailable', 'Agy CLI 不支持此权限模式。', 409);
  }
}

export function clearIdleTimer(entry: ManagedSession) {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
}

export type RunReadOnlyRpc = <T>(
  skipPermissions: boolean,
  operation: (rpc: AgyRpc) => Promise<T>,
) => Promise<T>;
export type RecordAcpModels = (result: AcpSessionInitResult, entry?: ManagedSession) => ReplyModels;
export type ChangePublisher = (change: NativeChange) => void;

const idleSessionTimeoutMs = 30_000;
const maxIdleLoadedSessions = 8;
export const MANAGED_SESSION_IDLE_TTL_MS = 30 * 60_000;
export const MAX_MANAGED_SESSIONS = 256;
export const MAX_SUBMITTED_TURNS_PER_SESSION = 64;

export interface SessionRegistryOptions {
  onSessionUnloaded?: () => void;
  /** Idle TTL (ms) after which unloaded sessions without live work are evicted from `managed`. */
  managedIdleTtlMs?: number;
  /** Soft/hard upper bound on `managed` entries before evicting oldest unloaded idle sessions. */
  maxManagedSessions?: number;
  /** Injectable clock for deterministic idle-pruning tests. */
  now?: () => number;
}

function isIdleUnloadedEntry(entry: ManagedSession): boolean {
  return (
    !entry.loaded && !entry.activeTurn && entry.pendingApprovals.size === 0 && !entry.idleTimer
  );
}

export function createSessionRegistry(optionsOrCallback?: (() => void) | SessionRegistryOptions) {
  const opts: SessionRegistryOptions =
    typeof optionsOrCallback === 'function'
      ? { onSessionUnloaded: optionsOrCallback }
      : (optionsOrCallback ?? {});
  const onSessionUnloaded = opts.onSessionUnloaded;
  const managedIdleTtlMs = opts.managedIdleTtlMs ?? MANAGED_SESSION_IDLE_TTL_MS;
  const maxManagedSessions = Math.max(1, opts.maxManagedSessions ?? MAX_MANAGED_SESSIONS);
  const now = opts.now ?? Date.now;
  const managed = new Map<string, ManagedSession>();
  let pruneTimer: NodeJS.Timeout | undefined;

  function clearPruneTimer() {
    if (pruneTimer) {
      clearTimeout(pruneTimer);
      pruneTimer = undefined;
    }
  }

  function scheduleStalePrune() {
    clearPruneTimer();
    if (!Number.isFinite(managedIdleTtlMs) || managedIdleTtlMs <= 0) return;
    let earliestExpiry = Number.POSITIVE_INFINITY;
    for (const entry of managed.values()) {
      if (!isIdleUnloadedEntry(entry)) continue;
      const expiry = entry.lastAccessedAt + managedIdleTtlMs;
      if (expiry < earliestExpiry) earliestExpiry = expiry;
    }
    if (!Number.isFinite(earliestExpiry)) return;
    const delayMs = Math.max(1, Math.min(managedIdleTtlMs, earliestExpiry - now()));
    pruneTimer = setTimeout(() => {
      pruneTimer = undefined;
      pruneStaleManaged();
    }, delayMs);
    pruneTimer.unref();
  }

  function pruneStaleManaged(excludeId?: string): number {
    let evicted = 0;
    const currentTime = now();
    if (Number.isFinite(managedIdleTtlMs) && managedIdleTtlMs > 0) {
      for (const [id, entry] of [...managed]) {
        if (id === excludeId) continue;
        if (isIdleUnloadedEntry(entry) && currentTime - entry.lastAccessedAt >= managedIdleTtlMs) {
          managed.delete(id);
          evicted += 1;
        }
      }
    }
    if (managed.size > maxManagedSessions) {
      // First evict oldest idle unloaded sessions with no submitted turn mappings.
      for (const [id, entry] of [...managed]) {
        if (managed.size <= maxManagedSessions) break;
        if (id === excludeId) continue;
        if (isIdleUnloadedEntry(entry) && entry.submittedTurns.size === 0) {
          managed.delete(id);
          evicted += 1;
        }
      }
    }
    if (managed.size > maxManagedSessions) {
      // Hard capacity ceiling: evict oldest idle unloaded entries while never dropping active work.
      for (const [id, entry] of [...managed]) {
        if (managed.size <= maxManagedSessions) break;
        if (id === excludeId) continue;
        if (isIdleUnloadedEntry(entry)) {
          managed.delete(id);
          evicted += 1;
        }
      }
    }
    scheduleStalePrune();
    return evicted;
  }

  function getOrCreateManaged(
    info: Pick<NativeSession, 'nativeId' | 'cwd' | 'title' | 'updatedAt'>,
  ) {
    const currentTime = now();
    let entry = managed.get(info.nativeId);
    if (!entry) {
      entry = {
        nativeId: info.nativeId,
        cwd: info.cwd,
        title: info.title,
        updatedAt: info.updatedAt,
        lastAccessedAt: currentTime,
        loaded: false,
        pendingApprovals: new Map(),
        submittedTurns: new Map(),
        terminalOverrides: new Map(),
        terminalFailureNotices: new Map(),
      };
      managed.set(info.nativeId, entry);
    } else {
      // Refresh LRU insertion order on access.
      managed.delete(info.nativeId);
      managed.set(info.nativeId, entry);
      entry.lastAccessedAt = currentTime;
      if (info.cwd) entry.cwd = info.cwd;
      if (info.title) entry.title = info.title;
      if (info.updatedAt && info.updatedAt > entry.updatedAt) entry.updatedAt = info.updatedAt;
    }
    pruneStaleManaged(info.nativeId);
    return entry;
  }

  function scheduleIdleClose(entry: ManagedSession) {
    clearIdleTimer(entry);
    entry.lastAccessedAt = now();
    if (!entry.loaded || entry.activeTurn || entry.pendingApprovals.size > 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (!entry.loaded || entry.activeTurn || entry.pendingApprovals.size > 0) return;
      void unloadSession(entry);
    }, idleSessionTimeoutMs);
    entry.idleTimer.unref();

    // Cap idle loaded sessions while never evicting active turns.
    const idleLoaded = [...managed.values()].filter(
      (item) => item.loaded && !item.activeTurn && item.pendingApprovals.size === 0,
    );
    if (idleLoaded.length > maxIdleLoadedSessions) {
      void unloadSession(idleLoaded[0]);
    }
  }

  async function unloadSession(entry: ManagedSession) {
    clearIdleTimer(entry);
    entry.lastAccessedAt = now();
    const rpc = entry.rpc;
    entry.rpc = undefined;
    entry.rpcBypass = undefined;
    entry.unloadAfterTurn = false;
    if (!entry.loaded) {
      pruneStaleManaged(entry.nativeId);
      return;
    }
    entry.loaded = false;
    try {
      await rpc?.request('session/close', { sessionId: entry.nativeId }, { timeoutMs: 5_000 });
    } catch {
      // Ignore close failures on disconnected transports.
    } finally {
      pruneStaleManaged(entry.nativeId);
      onSessionUnloaded?.();
    }
  }

  function clear() {
    clearPruneTimer();
    for (const entry of managed.values()) clearIdleTimer(entry);
    managed.clear();
  }

  return {
    managed,
    getOrCreateManaged,
    scheduleIdleClose,
    unloadSession,
    pruneStaleManaged,
    clear,
  };
}
export type SessionRegistry = ReturnType<typeof createSessionRegistry>;

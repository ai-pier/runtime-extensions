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
import { type TranscriptSnapshot } from './store.ts';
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
  loaded: boolean;
  forked?: boolean;
  preForkReplay?: TranscriptSnapshot;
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

export function createSessionRegistry(onSessionUnloaded?: () => void) {
  const managed = new Map<string, ManagedSession>();
  function getOrCreateManaged(
    info: Pick<NativeSession, 'nativeId' | 'cwd' | 'title' | 'updatedAt'>,
  ) {
    let entry = managed.get(info.nativeId);
    if (!entry) {
      entry = {
        nativeId: info.nativeId,
        cwd: info.cwd,
        title: info.title,
        updatedAt: info.updatedAt,
        loaded: false,
        pendingApprovals: new Map(),
        submittedTurns: new Map(),
        terminalOverrides: new Map(),
        terminalFailureNotices: new Map(),
      };
      managed.set(info.nativeId, entry);
    } else {
      if (info.cwd) entry.cwd = info.cwd;
      if (info.title) entry.title = info.title;
      if (info.updatedAt && info.updatedAt > entry.updatedAt) entry.updatedAt = info.updatedAt;
    }
    return entry;
  }

  function scheduleIdleClose(entry: ManagedSession) {
    clearIdleTimer(entry);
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
    const rpc = entry.rpc;
    entry.rpc = undefined;
    entry.rpcBypass = undefined;
    entry.unloadAfterTurn = false;
    if (!entry.loaded) return;
    entry.loaded = false;
    try {
      await rpc?.request('session/close', { sessionId: entry.nativeId }, { timeoutMs: 5_000 });
    } catch {
      // Ignore close failures on disconnected transports.
    } finally {
      onSessionUnloaded?.();
    }
  }

  return { managed, getOrCreateManaged, scheduleIdleClose, unloadSession };
}
export type SessionRegistry = ReturnType<typeof createSessionRegistry>;

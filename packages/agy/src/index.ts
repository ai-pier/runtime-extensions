import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { LRUCache } from 'lru-cache';
import {
  PierError,
  validateQuestionResponse,
  validateReplySettings,
  type Access,
  type Activity,
  type Adapter,
  type Approval,
  type CatalogScan,
  type Decision,
  type DetailReadOptions,
  type HistoryObservationRequest,
  type HistoryRequest,
  type Message,
  type NativeChange,
  type NativeDetail,
  type NativeHistoryPage,
  type NativeObservation,
  type NativeSession,
  type NativeStreamUpdate,
  type NativeToolBody,
  type PierMcpAccess,
  type Receipt,
  type ReplyImage,
  type ReplyModels,
  type ReplySettings,
  type SessionMcpProvider,
  type StepStatus,
  type ToolBodyRef,
} from '@ai-pier/core';
import {
  buildPendingApproval,
  pickAutoApproveOption,
  type PendingAgyApproval,
} from './approvals.ts';
import { heldAgyWriters } from './locks.ts';
import {
  acpPromptResult,
  acpSessionInitResult,
  acpSessionListResult,
  acpSessionUpdateNotice,
  agyFullAccessModeId,
  agyPermissionModes,
  buildAcpPromptParams,
  currentSelection,
  decodeAcp,
  parseModelsFromAcp,
  parseModelsFromCli,
  resolveAcpSelection,
  toAcpMcpServers,
  type AcpSessionInitResult,
  type AcpSessionUpdate,
} from './protocol.ts';
import { agyQuestionResult, parseAgyQuestion, type AgyQuestion } from './questions.ts';
import {
  alignActiveTurnRanges,
  applyToolBodyMode,
  assignTurnInputSourceMessageId,
  buildHistoryPage,
  buildSnapshotFromAcpUpdates,
  listStoredSessions,
  lookupStoredSession,
  mergeSnapshots,
  normalizeTimestamp,
  observeSnapshot,
  paginateSnapshot,
  readStoredImage,
  readTranscriptSnapshot,
  resolveStoredToolBody,
  slicePrefixSnapshot,
  type StoredSession,
  type TranscriptSnapshot,
} from './store.ts';
import { connectAgy, type AgyRpc, type ConnectAgyOptions } from './transport.ts';
import { createTransportSlot, type TransportSlotManager } from './transport-slot.ts';
import { observeAgyFiles } from './watch.ts';

export type { AgyRpc } from './transport.ts';
export { createAgyAppAdapter, resolveAppModelSlug, type AgyAppOptions } from './app.ts';
export {
  bridgeProtocolVersion,
  createAgyAppBridgeClient,
  defaultBridgeSocketPath,
  defaultSidecarId,
  type AgyAppBridge,
  type BridgeHealth,
} from './app-bridge.ts';
export {
  extractConversationId,
  startAgyAppSidecar,
  type AgentApiRunner,
  type StartSidecarOptions,
} from './app-sidecar.ts';
export { agyPermissionModes, parseModelsFromAcp, parseModelsFromCli } from './protocol.ts';
export {
  buildSnapshotFromAcpUpdates,
  buildSnapshotFromRows,
  pierAttachmentHeader,
  extractUserInput,
  formatPromptWithImagePaths,
} from './store.ts';

const execFileAsync = promisify(execFile);
const diagnostics = channel('ai-pier.agy.observation');
const idleSessionTimeoutMs = 30_000;
const maxIdleLoadedSessions = 8;

export interface AgyOptions {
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
}

interface StreamedAssistantSegment {
  messageId: string;
  sourceMessageId: string;
  text: string;
  textHash?: string;
}

interface SubmittedSteer {
  requestId?: string;
  text: string;
  hasImages: boolean;
}

interface SubmittedTurn {
  baseTurnCount: number;
  localBaseAnchored: boolean;
  requestId?: string;
  userTextHash: string;
  hasUserImages: boolean;
  extraTurns: number;
  steers: SubmittedSteer[];
  segments: StreamedAssistantSegment[];
}

interface ActiveStream {
  rawKey: string;
  messageId: string;
  sourceMessageId: string;
}

interface ActiveTurn {
  turnId: string;
  rpc: AgyRpc;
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

interface ManagedSession {
  nativeId: string;
  cwd: string;
  title: string;
  updatedAt: string;
  loaded: boolean;
  forked?: boolean;
  preForkReplay?: TranscriptSnapshot;
  skipPermissions?: boolean;
  preferredMode?: string;
  rpc?: AgyRpc;
  mcpAccess?: PierMcpAccess;
  currentSettings?: ReplySettings;
  activeTurn?: ActiveTurn;
  pendingApprovals: Map<string, PendingAgyApproval>;
  submittedTurns: Map<number, SubmittedTurn>;
  terminalOverrides: Map<string, 'failed' | 'interrupted'>;
  idleTimer?: NodeJS.Timeout;
}

async function originalDirectory(cwd: string): Promise<string | undefined> {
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

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function validateModeId(modeId?: string) {
  if (!modeId) return;
  if (!agyPermissionModes.some((mode) => mode.id === modeId)) {
    throw new PierError('permission_mode_unavailable', 'Agy CLI 不支持此权限模式。', 409);
  }
}

export function createAgyAdapter(options: AgyOptions = {}): Adapter {
  const env = options.env ?? process.env;
  const executable = options.executable ?? 'agy';
  const profile = resolve(
    options.profile ?? env.PIER_AGY_HOME ?? join(homedir(), '.gemini', 'antigravity-cli'),
  );
  const mcp = options.mcp;
  const checkWriters = options.checkWriters ?? heldAgyWriters;
  const watchAgyFiles = options.observeFiles ?? observeAgyFiles;

  const observerId = randomUUID();
  const listeners = new Set<(hint: NativeChange) => void>();
  const managed = new Map<string, ManagedSession>();
  const replayCaptures = new Map<string, AcpSessionUpdate[]>();
  const replayReads = new Map<string, Promise<TranscriptSnapshot>>();
  const inheritedPrefixes = new LRUCache<string, TranscriptSnapshot>({ max: 32 });

  const connector = options.connectRpc ?? connectAgy;
  const standardSlot: TransportSlotManager = createTransportSlot({
    fixedRpc: options.rpc,
    connect: (onClose) => connector({ profile, executable, env, skipPermissions: false }, onClose),
    onFrame: (rpc, frame) => handleRpcFrame(rpc, frame),
  });
  const bypassSlot: TransportSlotManager = createTransportSlot({
    fixedRpc: options.rpc,
    connect: (onClose) => connector({ profile, executable, env, skipPermissions: true }, onClose),
    onFrame: (rpc, frame) => handleRpcFrame(rpc, frame),
  });
  let cachedModels: { at: number; catalog: ReplyModels } | undefined;
  let closed = false;

  const publish = (hint: NativeChange) => {
    for (const listener of [...listeners]) {
      try {
        listener(hint);
      } catch {
        // Ignore observer listener failures.
      }
    }
  };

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
      };
      managed.set(info.nativeId, entry);
    } else {
      if (info.cwd) entry.cwd = info.cwd;
      if (info.title) entry.title = info.title;
      if (info.updatedAt && info.updatedAt > entry.updatedAt) entry.updatedAt = info.updatedAt;
    }
    return entry;
  }

  function clearIdleTimer(entry: ManagedSession) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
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
    if (!entry.loaded) return;
    entry.loaded = false;
    try {
      await rpc?.request('session/close', { sessionId: entry.nativeId }, { timeoutMs: 5_000 });
    } catch {
      // Ignore close failures on disconnected transports.
    }
  }

  function flushTurnLiveText(nativeId: string, turn: ActiveTurn) {
    if (turn.liveTimer) {
      clearTimeout(turn.liveTimer);
      turn.liveTimer = undefined;
    }
    if (!turn.liveChanged.size) return;
    const ids = [...turn.liveChanged];
    turn.liveChanged.clear();
    for (const itemId of ids) {
      const text = turn.liveAccumulated.get(itemId);
      if (text) {
        const phase = turn.livePhases.get(itemId);
        publish({
          nativeId,
          scope: 'messages',
          liveText: {
            turnId: turn.turnId,
            itemId,
            observerId,
            fromStart: true,
            text,
            ...(phase && { phase }),
          },
        });
      }
    }
  }

  function textDigest(text: string): string {
    return createHash('sha256').update(text).digest('base64url');
  }

  function closeActiveStream(turn: ActiveTurn) {
    if (!turn.onStream || !turn.activeStream) return;
    const { messageId, sourceMessageId } = turn.activeStream;
    turn.activeStream = undefined;
    turn.closedStreams.add(messageId);
    turn.liveSegmentIndex++;
    const seg = turn.streamedById.get(messageId);
    if (seg) {
      const trimmed = seg.text.trim();
      seg.textHash = trimmed ? textDigest(trimmed) : '';
      seg.text = '';
    }
    try {
      turn.onStream({ type: 'complete', messageId, sourceMessageId });
    } catch {
      // Ignore stream consumer errors.
    }
  }

  function rangeMatchesSubmittedUser(
    messages: readonly Message[],
    range: TranscriptSnapshot['ranges'][number],
    turn: SubmittedTurn,
  ): boolean {
    if (turn.userTextHash) {
      for (let idx = range.start; idx < range.end; idx++) {
        const msg = messages[idx];
        if (msg.role === 'user') {
          const trimmed = msg.text.trim();
          if (trimmed && textDigest(trimmed) === turn.userTextHash) return true;
        }
      }
      return false;
    }
    if (turn.hasUserImages) {
      for (let idx = range.start; idx < range.end; idx++) {
        const msg = messages[idx];
        if (msg.role === 'user' && msg.nativeType === 'userImage') return true;
      }
      return false;
    }
    return true;
  }

  function reconcileSubmittedTurns(
    entry: ManagedSession,
    messages: Message[],
    ranges: TranscriptSnapshot['ranges'],
    mutateMessages: boolean,
    isFullReplay: boolean,
  ): number | undefined {
    if (!entry.submittedTurns.size || !ranges.length) return undefined;
    const ordered = [...entry.submittedTurns.values()].sort(
      (a, b) => a.baseTurnCount - b.baseTurnCount,
    );
    const resolved = new Map<SubmittedTurn, number>();
    const claimed = new Set<number>();
    const unanchored: SubmittedTurn[] = [];

    for (const turn of ordered) {
      const useExactIndex = turn.localBaseAnchored && !(isFullReplay && entry.forked);
      if (useExactIndex) {
        if (turn.baseTurnCount < ranges.length) {
          resolved.set(turn, turn.baseTurnCount);
          claimed.add(turn.baseTurnCount);
        }
      } else {
        unanchored.push(turn);
      }
    }

    let tailCursor = ranges.length - 1;
    for (let i = unanchored.length - 1; i >= 0; i--) {
      const turn = unanchored[i];
      let matchedRangeIdx = -1;
      const preferredMaxIdx = tailCursor - turn.extraTurns;
      for (let idx = preferredMaxIdx; idx >= 0; idx--) {
        if (claimed.has(idx)) continue;
        if (rangeMatchesSubmittedUser(messages, ranges[idx], turn)) {
          matchedRangeIdx = idx;
          break;
        }
      }
      if (matchedRangeIdx < 0 && turn.extraTurns > 0) {
        const fallbackMinIdx = Math.max(0, preferredMaxIdx + 1);
        for (let idx = tailCursor; idx >= fallbackMinIdx; idx--) {
          if (claimed.has(idx)) continue;
          if (rangeMatchesSubmittedUser(messages, ranges[idx], turn)) {
            matchedRangeIdx = idx;
            break;
          }
        }
      }
      if (matchedRangeIdx >= 0) {
        resolved.set(turn, matchedRangeIdx);
        claimed.add(matchedRangeIdx);
        tailCursor = matchedRangeIdx - 1;
      }
    }

    const aligned = [...resolved.entries()].sort((a, b) => a[1] - b[1]);
    const active = entry.activeTurn;
    let activeRangeIdx: number | undefined;

    for (let i = 0; i < aligned.length; i++) {
      const [turn, startTurnIdx] = aligned[i];
      if (active?.submittedTurn === turn) activeRangeIdx = startTurnIdx;
      const startRange = ranges[startTurnIdx];
      if (!startRange) continue;
      if (mutateMessages && turn.requestId) {
        assignTurnInputSourceMessageId(messages, startRange, turn.requestId);
      }

      const nextTurnIdx = aligned[i + 1]?.[1];
      const maxEndTurnIdx = Math.min(
        ranges.length - 1,
        startTurnIdx + turn.extraTurns,
        nextTurnIdx !== undefined ? nextTurnIdx - 1 : ranges.length - 1,
      );
      if (maxEndTurnIdx < startTurnIdx) continue;
      if (mutateMessages && turn.steers.length) {
        let steerCursor = startTurnIdx + 1;
        for (const steer of turn.steers) {
          if (steerCursor > maxEndTurnIdx) break;
          const candidate = ranges[steerCursor];
          if (
            !candidate ||
            !rangeMatchesUserInput(messages, candidate, steer.text, steer.hasImages)
          ) {
            break;
          }
          if (steer.requestId) {
            assignTurnInputSourceMessageId(messages, candidate, steer.requestId);
          }
          steerCursor++;
        }
      }
      if (!turn.segments.length) continue;
      const endMsgIdx = ranges[maxEndTurnIdx].end;

      let diskCursor = startRange.start;
      for (const seg of turn.segments) {
        const expectedHash = seg.textHash;
        const expectedText = expectedHash === undefined ? seg.text.trim() : '';
        if (expectedHash === '' || (expectedHash === undefined && !expectedText)) continue;

        let matchedIdx = -1;
        for (let idx = diskCursor; idx < endMsgIdx; idx++) {
          const msg = messages[idx];
          if (msg.role !== 'assistant' || msg.nativeType !== 'agentMessage') continue;
          const diskText = msg.text.trim();
          const matches =
            expectedHash !== undefined
              ? diskText.length > 0 && textDigest(diskText) === expectedHash
              : diskText === expectedText;
          if (matches) {
            matchedIdx = idx;
            break;
          }
        }
        if (matchedIdx < 0) continue;
        if (mutateMessages) {
          messages[matchedIdx] = {
            ...messages[matchedIdx],
            sourceMessageId: seg.sourceMessageId,
          };
        }
        if (
          active &&
          active.submittedTurn === turn &&
          active.activeStream?.messageId === seg.messageId
        ) {
          closeActiveStream(active);
        }
        diskCursor = matchedIdx + 1;
      }
    }
    return activeRangeIdx;
  }

  function rangeMatchesUserInput(
    messages: readonly Message[],
    range: TranscriptSnapshot['ranges'][number],
    text: string,
    hasImages: boolean,
  ): boolean {
    const trimmed = text.trim();
    if (trimmed) {
      for (let idx = range.start; idx < range.end; idx++) {
        const msg = messages[idx];
        if (
          msg.role === 'user' &&
          msg.nativeType === 'userMessage' &&
          msg.text.trim() === trimmed
        ) {
          return true;
        }
      }
      return false;
    }
    if (hasImages) {
      for (let idx = range.start; idx < range.end; idx++) {
        const msg = messages[idx];
        if (msg.role === 'user' && msg.nativeType === 'userImage') return true;
      }
      return false;
    }
    return true;
  }

  async function resolvePersistedTurnSpan(
    entry: ManagedSession,
    turn: ActiveTurn,
    cleanUnmatched = false,
  ): Promise<{ initialTurnId: string; terminalTurnId: string; rangeIds: string[] } | undefined> {
    try {
      const snapshot = await readTranscriptSnapshot(profile, entry.nativeId);
      if (!snapshot?.ranges.length) return undefined;
      const { messages, ranges } = snapshot;

      let startIdx = -1;
      if (turn.localBaseAnchored) {
        const range = ranges[turn.baseTurnCount];
        if (
          range &&
          rangeMatchesUserInput(messages, range, turn.userText, turn.userImages.length > 0)
        ) {
          startIdx = turn.baseTurnCount;
        } else if (
          cleanUnmatched &&
          range &&
          turn.submittedTurn &&
          entry.submittedTurns.get(turn.baseTurnCount) === turn.submittedTurn
        ) {
          entry.submittedTurns.delete(turn.baseTurnCount);
        }
      } else {
        const preferredMax = Math.min(ranges.length - 1, ranges.length - 1 - turn.steers.length);
        for (let idx = preferredMax; idx >= 0; idx--) {
          if (
            rangeMatchesUserInput(messages, ranges[idx], turn.userText, turn.userImages.length > 0)
          ) {
            startIdx = idx;
            break;
          }
        }
        if (startIdx < 0 && turn.steers.length > 0) {
          for (let idx = ranges.length - 1; idx > preferredMax; idx--) {
            if (
              rangeMatchesUserInput(
                messages,
                ranges[idx],
                turn.userText,
                turn.userImages.length > 0,
              )
            ) {
              startIdx = idx;
              break;
            }
          }
        }
      }

      if (startIdx < 0) return undefined;

      let finalIdx = startIdx;
      for (let s = 0; s < turn.steers.length; s++) {
        const candidateIdx = startIdx + 1 + s;
        const candidate = ranges[candidateIdx];
        if (!candidate) break;
        const steer = turn.steers[s];
        if (!rangeMatchesUserInput(messages, candidate, steer.text, steer.hasImages)) break;
        finalIdx = candidateIdx;
      }

      return {
        initialTurnId: ranges[startIdx].id,
        terminalTurnId: ranges[finalIdx].id,
        rangeIds: ranges.slice(startIdx, finalIdx + 1).map((r) => r.id),
      };
    } catch (error) {
      diagnostics.publish({
        stage: 'turn-id',
        code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
      });
      return undefined;
    }
  }

  async function finishPromptTurn(
    entry: ManagedSession,
    turn: ActiveTurn,
    type: 'turn.completed' | 'turn.failed' | 'turn.interrupted',
    error?: unknown,
  ) {
    // A disconnect also rejects session/prompt. Only the owner may finish this turn.
    if (entry.activeTurn !== turn) return;
    entry.activeTurn = undefined;
    entry.pendingApprovals.clear();
    const admitted = turn.admitted;
    turn.admitted = true;
    flushTurnLiveText(entry.nativeId, turn);
    closeActiveStream(turn);

    const span = await resolvePersistedTurnSpan(entry, turn, true);
    if (span) {
      if (type === 'turn.failed' || type === 'turn.interrupted') {
        entry.terminalOverrides.set(
          span.terminalTurnId,
          type === 'turn.failed' ? 'failed' : 'interrupted',
        );
      } else {
        for (const id of span.rangeIds) entry.terminalOverrides.delete(id);
      }
    }
    const turnId = span?.terminalTurnId ?? turn.turnId;
    if (!admitted) {
      if (type === 'turn.failed') turn.admitReject?.(error);
      else turn.admitResolve?.(span?.initialTurnId);
    }
    if (type !== 'turn.completed') {
      try {
        turn.onStream?.(
          type === 'turn.failed' ? { type: 'turnFailed', turnId } : { type: 'interrupted' },
        );
      } catch {
        // Ignore stream callback errors.
      }
    }
    publish({
      nativeId: entry.nativeId,
      scope: 'messages',
      changedTurn: turnId,
      transition: { type, turnId },
    });
    publish({ nativeId: entry.nativeId, scope: 'session' });
    scheduleIdleClose(entry);
  }

  function handleRpcFrame(sourceRpc: AgyRpc, frame: Record<string, unknown> | null) {
    if (frame === null) {
      // Transport disconnected: fail only sessions owned by this transport.
      for (const entry of managed.values()) {
        if (entry.rpc !== sourceRpc) continue;
        clearIdleTimer(entry);
        entry.loaded = false;
        entry.rpc = undefined;
        if (entry.pendingApprovals.size > 0) {
          entry.pendingApprovals.clear();
          publish({ nativeId: entry.nativeId, scope: 'session' });
        }
        const turn = entry.activeTurn;
        if (turn) {
          void finishPromptTurn(
            entry,
            turn,
            'turn.failed',
            new PierError('agy_disconnected', 'Agy CLI 连接已断开。', 503),
          );
        }
      }
      return;
    }

    // Forms are independent of permission decisions, even in full-access mode.
    if (frame.method === 'elicitation/create') {
      const { id } = frame;
      if (typeof id !== 'string' && typeof id !== 'number') return;
      const params = asObject(frame.params);
      const sessionId = str(params.sessionId);
      const entry = managed.get(sessionId);
      const turn = entry?.activeTurn;
      if (!sourceRpc.respond) {
        sourceRpc.respondError?.(id, -32601, 'Elicitation unavailable');
        return;
      }
      if (!turn || entry?.rpc !== sourceRpc) {
        sourceRpc.respond(id, { action: 'cancel' });
        return;
      }
      if (turn.questions.has(id)) return;
      const question = parseAgyQuestion(params, turn.turnId);
      if (!question) {
        if (sourceRpc.respondError)
          sourceRpc.respondError(id, -32602, 'Unsupported elicitation form');
        else sourceRpc.respond(id, { action: 'cancel' });
        return;
      }
      turn.questions.set(id, question);
      if (!turn.admitted) {
        turn.admitted = true;
        turn.admitResolve?.();
      }
      publish({ nativeId: sessionId, scope: 'session' });
      return;
    }

    if (frame.method === '$/cancel_request') {
      const id = asObject(frame.params).requestId;
      if (typeof id !== 'string' && typeof id !== 'number') return;
      for (const entry of managed.values()) {
        if (entry.rpc !== sourceRpc || !entry.activeTurn?.questions.delete(id)) continue;
        publish({ nativeId: entry.nativeId, scope: 'session' });
        sourceRpc.respond?.(id, { action: 'cancel' });
        return;
      }
      return;
    }

    // 1. Server-to-client permission requests
    if (frame.method === 'session/request_permission' && 'id' in frame) {
      const sessionId = str(asObject(frame.params).sessionId);
      const entry = sessionId ? managed.get(sessionId) : undefined;
      if (entry?.skipPermissions) {
        const auto = pickAutoApproveOption(frame);
        if (auto) {
          if (entry.activeTurn && !entry.activeTurn.admitted) {
            entry.activeTurn.admitted = true;
            entry.activeTurn.admitResolve?.();
          }
          try {
            sourceRpc.respond?.(auto.requestId, {
              outcome: { outcome: 'selected', optionId: auto.optionId },
            });
          } catch {
            // Ignore response write error if already closed.
          }
          return;
        }
      }
      const pending = buildPendingApproval(frame, entry?.cwd);
      if (!pending || !entry) {
        try {
          sourceRpc.respond?.(frame.id as string | number, {
            outcome: { outcome: 'cancelled' },
          });
        } catch {
          // Ignore response write error if already closed.
        }
        return;
      }
      if (entry.activeTurn && !entry.activeTurn.admitted) {
        entry.activeTurn.admitted = true;
        entry.activeTurn.admitResolve?.();
      }
      entry.pendingApprovals.set(pending.card.key, pending);
      publish({ nativeId: sessionId, scope: 'session' });
      return;
    }

    // 2. session/update notifications
    const parsed = acpSessionUpdateNotice.safeParse(frame);
    if (!parsed.success) return;
    const { sessionId, update } = parsed.data.params;

    // If a replay capture is active for this sessionId (from session/load), record it!
    const capture = replayCaptures.get(sessionId);
    if (capture) {
      capture.push(update);
      return;
    }

    const entry = managed.get(sessionId);
    if (!entry) return;

    const kind = update.sessionUpdate;
    if (kind === 'session_info_update') {
      const title = str(update.title);
      if (title) {
        entry.title = title;
        entry.updatedAt = new Date().toISOString();
        publish({ nativeId: sessionId, scope: 'session' });
      }
      return;
    }

    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      const catalog = parseModelsFromAcp(
        { configOptions: update.configOptions as AcpSessionInitResult['configOptions'] },
        entry.currentSettings?.model,
      );
      if (catalog.models.length) cachedModels = { at: Date.now(), catalog };
      if (catalog.current) {
        entry.currentSettings = {
          ...entry.currentSettings,
          ...catalog.current,
          ...(entry.skipPermissions && { permissionMode: agyFullAccessModeId }),
        };
      }
      publish({ nativeId: sessionId, scope: 'session' });
      return;
    }

    if (kind === 'current_mode_update') {
      const modeId = str(update.currentModeId);
      if (modeId && !entry.skipPermissions) {
        entry.currentSettings = { ...entry.currentSettings, permissionMode: modeId };
        publish({ nativeId: sessionId, scope: 'session' });
      }
      return;
    }

    const turn = entry.activeTurn;
    if (!turn) return;

    if (!turn.admitted) {
      turn.admitted = true;
      turn.admitResolve?.();
    }

    entry.updatedAt = new Date().toISOString();
    turn.liveUpdates.push(update);

    if (kind === 'agent_message_chunk') {
      const content = asObject(update.content);
      const chunk = content.type === 'text' ? str(content.text) : '';
      if (!chunk) return;
      const explicitMessageId = str(update.messageId);
      if (turn.onStream) {
        let messageId: string;
        if (turn.activeStream && turn.activeStream.rawKey === explicitMessageId) {
          messageId = turn.activeStream.messageId;
        } else {
          closeActiveStream(turn);
          if (explicitMessageId) {
            const candidate = turn.closedStreams.has(explicitMessageId)
              ? `${explicitMessageId}-${turn.liveSegmentIndex}`
              : explicitMessageId;
            if (candidate.length <= 256 && !turn.closedStreams.has(candidate)) {
              messageId = candidate;
            } else {
              do {
                messageId = `${turn.turnId}-msg-${turn.liveSegmentIndex}`;
                if (!turn.closedStreams.has(messageId)) break;
                turn.liveSegmentIndex++;
              } while (true);
            }
          } else {
            messageId =
              turn.liveSegmentIndex === 0
                ? `${turn.turnId}-msg`
                : `${turn.turnId}-msg-${turn.liveSegmentIndex}`;
            while (turn.closedStreams.has(messageId)) {
              turn.liveSegmentIndex++;
              messageId = `${turn.turnId}-msg-${turn.liveSegmentIndex}`;
            }
          }
          const sourceMessageId = `${turn.turnId}:s${turn.streamSegmentSeq++}`;
          turn.activeStream = { rawKey: explicitMessageId, messageId, sourceMessageId };
          if (!turn.streamedById.has(messageId)) {
            const seg: StreamedAssistantSegment = { messageId, sourceMessageId, text: '' };
            turn.streamedById.set(messageId, seg);
            turn.submittedTurn?.segments.push(seg);
          }
          try {
            turn.onStream({ type: 'start', messageId });
          } catch {
            // Ignore consumer errors.
          }
        }
        const seg = turn.streamedById.get(messageId);
        if (seg && seg.text.length + chunk.length <= 4_000_000) {
          seg.text += chunk;
        }
        try {
          turn.onStream({ type: 'delta', messageId, text: chunk });
        } catch {
          // Ignore consumer errors.
        }
      } else if (listeners.size > 0) {
        const messageId =
          explicitMessageId ||
          (turn.liveSegmentIndex === 0
            ? `${turn.turnId}-msg`
            : `${turn.turnId}-msg-${turn.liveSegmentIndex}`);
        if (update.phase === 'commentary' || update.phase === 'final_answer') {
          turn.livePhases.set(messageId, update.phase);
        }
        const prev = turn.liveAccumulated.get(messageId) ?? '';
        if (prev.length + chunk.length <= 4_000_000) {
          turn.liveAccumulated.set(messageId, prev + chunk);
          turn.liveChanged.add(messageId);
          turn.liveTimer ??= setTimeout(() => flushTurnLiveText(sessionId, turn), 60).unref();
        }
      }
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const itemId = str(update.toolCallId) || str(update.name) || 'tool';
      const isNewToolCall = kind === 'tool_call' || !turn.seenToolCallIds.has(itemId);
      turn.seenToolCallIds.add(itemId);
      if (isNewToolCall) {
        if (turn.liveChanged.size > 0) {
          for (const id of turn.liveChanged) {
            turn.livePhases.set(id, 'commentary');
          }
          flushTurnLiveText(sessionId, turn);
        }
        if (!turn.onStream && turn.liveAccumulated.size > 0) {
          turn.liveSegmentIndex++;
        }
        closeActiveStream(turn);
      }
      const status = str(update.status).toLowerCase();
      const transitionType =
        status === 'completed' ||
        status === 'failed' ||
        status === 'error' ||
        status === 'cancelled' ||
        status === 'canceled'
          ? 'item.completed'
          : 'item.started';
      publish({
        nativeId: sessionId,
        scope: 'messages',
        changedTurn: turn.turnId,
        transition: {
          type: transitionType,
          turnId: turn.turnId,
          itemId,
          nativeType: 'toolCall',
        },
      });
      return;
    }

    if (kind === 'agent_thought_chunk' || kind === 'plan') {
      if (kind === 'agent_thought_chunk' || Array.isArray(update.entries)) {
        closeActiveStream(turn);
      }
      publish({
        nativeId: sessionId,
        scope: 'messages',
        changedTurn: turn.turnId,
      });
    }
  }

  function slotFor(skipPermissions = false): TransportSlotManager {
    return options.rpc ? standardSlot : skipPermissions ? bypassSlot : standardSlot;
  }

  async function openRpc(skipPermissions = false): Promise<AgyRpc> {
    if (closed) throw new PierError('agy_disconnected', 'Agy CLI 适配器已关闭。', 503);
    return (await slotFor(skipPermissions).acquire()).rpc;
  }

  async function runReadOnlyRpc<T>(
    skipPermissions: boolean,
    operation: (rpc: AgyRpc) => Promise<T>,
  ): Promise<T> {
    if (closed) throw new PierError('agy_disconnected', 'Agy CLI 适配器已关闭。', 503);
    const slot = slotFor(skipPermissions);
    const { rpc, reused } = await slot.acquire();
    try {
      return await operation(rpc);
    } catch (error) {
      if (
        reused &&
        !options.rpc &&
        !closed &&
        error instanceof PierError &&
        error.code === 'agy_disconnected'
      ) {
        slot.invalidate(rpc);
        const fresh = await slot.acquire();
        return await operation(fresh.rpc);
      }
      throw error;
    }
  }

  function recordAcpModels(result: AcpSessionInitResult, entry?: ManagedSession) {
    const catalog = parseModelsFromAcp(result, entry?.currentSettings?.model);
    if (catalog.models.length > 0) {
      cachedModels = { at: Date.now(), catalog };
    }
    if (entry && catalog.current) {
      entry.currentSettings = {
        ...entry.currentSettings,
        ...catalog.current,
        ...(entry.skipPermissions && { permissionMode: agyFullAccessModeId }),
      };
    }
    return catalog;
  }

  async function discoverModels(fallbackSlug?: string): Promise<ReplyModels> {
    if (options.listModels) {
      const catalog = await options.listModels();
      if (fallbackSlug && !catalog.current) {
        const current = currentSelection(catalog.models, fallbackSlug);
        return { ...catalog, ...(current && { current }) };
      }
      return catalog;
    }
    if (cachedModels && Date.now() - cachedModels.at < 60_000) {
      const catalog = cachedModels.catalog;
      if (fallbackSlug) {
        const current = currentSelection(catalog.models, fallbackSlug);
        return { ...catalog, ...(current && { current: { ...catalog.current, ...current } }) };
      }
      return catalog;
    }
    try {
      const { stdout } = await execFileAsync(executable, ['models'], {
        env,
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const catalog = parseModelsFromCli(stdout, fallbackSlug);
      if (catalog.models.length > 0) {
        cachedModels = { at: Date.now(), catalog };
      }
      return catalog;
    } catch (error) {
      diagnostics.publish({
        stage: 'models',
        code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
      });
      throw new PierError(
        'reply_settings_unavailable',
        '无法获取 Agy CLI 可用模型列表，请检查登录状态。',
        503,
      );
    }
  }

  async function listFromRpc(): Promise<StoredSession[]> {
    return runReadOnlyRpc(false, async (rpc) => {
      const sessions: StoredSession[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const raw = await rpc.request('session/list', cursor ? { cursor } : {}, {
          timeoutMs: 15_000,
        });
        const page = decodeAcp(acpSessionListResult, raw, 'session/list');
        for (const item of page.sessions) {
          sessions.push({
            nativeId: item.sessionId,
            title: (item.title ?? '').trim(),
            cwd: item.cwd,
            updatedAt: normalizeTimestamp(item.updatedAt),
          });
        }
        cursor = page.nextCursor ?? undefined;
        if (cursor) {
          if (seenCursors.has(cursor)) {
            throw new PierError('agy_protocol', 'Agy CLI 返回了重复的分页游标。', 502);
          }
          seenCursors.add(cursor);
        }
      } while (cursor);
      return sessions;
    });
  }

  async function resolveStoredOrRpcSession(nativeId: string): Promise<StoredSession> {
    const live = managed.get(nativeId);
    const stored = await lookupStoredSession(profile, nativeId);
    if (stored) {
      if (live) {
        return {
          ...stored,
          title: live.title || stored.title,
          cwd: stored.cwd || live.cwd,
          updatedAt: live.updatedAt > stored.updatedAt ? live.updatedAt : stored.updatedAt,
        };
      }
      return stored;
    }
    if (live) {
      return {
        nativeId: live.nativeId,
        title: live.title,
        cwd: live.cwd,
        updatedAt: live.updatedAt,
      };
    }
    if (options.rpc) {
      const list = await listFromRpc();
      const found = list.find((item) => item.nativeId === nativeId);
      if (found) return found;
    } else {
      // Fallback for un-indexed sessions (e.g. brand-new DB or un-imported legacy ACP sessions).
      try {
        const list = await listFromRpc();
        const found = list.find((item) => item.nativeId === nativeId);
        if (found) return found;
      } catch (error) {
        if (error instanceof PierError && error.code === 'session_not_found') throw error;
      }
    }
    throw new PierError('session_not_found', '原生来源中没有找到这段会话', 404);
  }

  async function activityFor(
    session: StoredSession,
    writers: ReadonlySet<string>,
  ): Promise<Activity> {
    const entry = managed.get(session.nativeId);
    if (entry?.pendingApprovals.size) {
      const oldest = [...entry.pendingApprovals.values()][0];
      return { state: 'waiting-approval', since: oldest.createdAt };
    }
    if (entry?.activeTurn) {
      if (entry.activeTurn.questions.size) return { state: 'waiting-input' };
      return { state: 'running', since: entry.activeTurn.startedAt };
    }
    if (writers.has(session.nativeId)) {
      const running =
        session.nativeStatus === 'CASCADE_RUN_STATUS_RUNNING' || session.notFullyIdle === true;
      return { state: running ? 'running' : 'idle' };
    }
    return { state: 'idle' };
  }

  function steerTarget(entry?: ManagedSession) {
    if (closed || !entry?.loaded || entry.pendingApprovals.size || !entry.rpc) return;
    if (entry.activeTurn?.rpc === entry.rpc) return entry.activeTurn;
  }

  async function accessFor(session: StoredSession, writers: ReadonlySet<string>): Promise<Access> {
    const cwd = await originalDirectory(session.cwd);
    if (!cwd) {
      return { mode: 'read-only', reason: '原项目目录不可用，当前仅可查看历史。' };
    }
    if (writers.has(session.nativeId)) {
      return {
        mode: 'read-only',
        reasonCode: 'session_in_use',
        reason: '原 Agy CLI 终端仍持有这段会话，请在那里继续或退出后续聊。',
      };
    }
    const entry = managed.get(session.nativeId);
    if (entry?.pendingApprovals.size) {
      return { mode: 'read-only', reason: 'Agy CLI 正在等待原生审批。' };
    }
    if (entry?.activeTurn && !steerTarget(entry)) {
      return { mode: 'read-only', reason: '原 Agy CLI 执行端已变更。' };
    }
    return { mode: 'reply' };
  }

  async function loadReplaySnapshot(nativeId: string, cwd: string): Promise<TranscriptSnapshot> {
    const inFlight = replayReads.get(nativeId);
    if (inFlight) return inFlight;

    const task = (async () => {
      const entry = managed.get(nativeId);
      const wasLoaded = entry?.loaded === true && Boolean(entry.rpc && !entry.rpc.closed);
      const preferBypass = Boolean(
        entry?.skipPermissions || entry?.preferredMode === agyFullAccessModeId,
      );
      const replayMcp =
        wasLoaded && entry?.mcpAccess && mcp ? toAcpMcpServers(mcp.servers(entry.mcpAccess)) : [];
      const runReplay = async (rpc: AgyRpc) => {
        const updates: AcpSessionUpdate[] = [];
        replayCaptures.set(nativeId, updates);
        try {
          const raw = await rpc.request(
            'session/load',
            { sessionId: nativeId, cwd, mcpServers: replayMcp },
            { timeoutMs: 25_000 },
          );
          const init = decodeAcp(acpSessionInitResult, raw, 'session/load');
          // Avoid clobbering an unloaded session's remembered preferredMode with a cold replay's default mode.
          recordAcpModels(init, wasLoaded ? entry : undefined);
        } finally {
          replayCaptures.delete(nativeId);
        }
        if (!wasLoaded && !entry?.activeTurn) {
          try {
            await rpc.request('session/close', { sessionId: nativeId }, { timeoutMs: 5_000 });
          } catch {
            // Ignore close error after read-only replay.
          }
        }
        return buildSnapshotFromAcpUpdates(nativeId, updates);
      };
      if (wasLoaded && entry?.rpc) {
        return runReplay(entry.rpc);
      }
      return runReadOnlyRpc(preferBypass, runReplay);
    })().finally(() => {
      replayReads.delete(nativeId);
    });
    replayReads.set(nativeId, task);
    return task;
  }

  function applySubmittedRequestIds(
    nativeId: string,
    snapshot: TranscriptSnapshot,
    isFullReplay = false,
  ): TranscriptSnapshot {
    const entry = managed.get(nativeId);
    if (!entry?.submittedTurns.size && !entry?.activeTurn && !entry?.terminalOverrides.size) {
      return snapshot;
    }

    let messages = [...snapshot.messages];
    const ranges = snapshot.ranges.map((r) => ({ ...r }));
    const toolBodies = new Map(snapshot.toolBodies);
    const images = new Map(snapshot.images);

    // Align submitted user turns and flushed assistant messages with their exact requestId /
    // streamed sourceMessageId so EventStore anchoring and canonicalMessage() reconcile seamlessly.
    const activeRangeIdx = reconcileSubmittedTurns(entry, messages, ranges, true, isFullReplay);

    if (entry.terminalOverrides.size) {
      let rehashed = false;
      for (const range of ranges) {
        const override = entry.terminalOverrides.get(range.id);
        if (!override) continue;
        if (range.status === 'failed' || range.status === 'interrupted') {
          entry.terminalOverrides.delete(range.id);
        } else {
          range.status = override;
          range.revision = `${range.revision}:${override}`;
          rehashed = true;
        }
      }
      if (rehashed) {
        const prefix = createHash('sha256');
        for (const range of ranges) {
          range.previousRevision = prefix.copy().digest('base64url');
          prefix.update(range.revision);
        }
      }
    }

    const active = entry.activeTurn;
    if (active) {
      const flushed = active.submittedTurn
        ? activeRangeIdx !== undefined
        : ranges.length > active.baseTurnCount;
      if (!flushed) {
        // Disk hasn't flushed this turn's USER_INPUT yet: project the active turn cleanly.
        const start = messages.length;
        const sourceMessageId = active.requestId ?? `${active.turnId}-user`;
        if (active.userText.trim() || !active.userImages.length) {
          messages.push({
            id: `${active.turnId}/user`,
            turnId: active.turnId,
            sourceMessageId,
            nativeType: 'userMessage',
            role: 'user',
            text: active.userText,
            at: active.startedAt,
          });
        }
        active.userImages.forEach((img, imgIndex) => {
          const name = '图片';
          const key = createHash('sha256')
            .update(JSON.stringify([nativeId, active.turnId, 'input-live', imgIndex]))
            .digest('hex');
          images.set(key, {
            key,
            name,
            mediaType: img.mediaType,
            base64: img.data,
          });
          messages.push({
            id: `${active.turnId}/image-${imgIndex}`,
            turnId: active.turnId,
            sourceMessageId,
            nativeType: 'userImage',
            role: 'user',
            text: name,
            at: active.startedAt,
            presentation: {
              kind: 'attachment',
              mediaType: img.mediaType,
              name,
              imageKey: key,
              imageSource: 'input',
            },
          });
        });
        if (active.liveUpdates.length > 0) {
          const liveProjection = buildSnapshotFromAcpUpdates(nativeId, active.liveUpdates);
          for (const msg of liveProjection.messages) {
            // Avoid duplicating streamed assistant text if onStream/liveText is already handling it;
            // keep tool calls, reasoning, and plans visible immediately.
            if (msg.nativeType === 'agentMessage') continue;
            messages.push({ ...msg, turnId: active.turnId, id: `${active.turnId}/${msg.id}` });
          }
          for (const [, tb] of liveProjection.toolBodies) {
            toolBodies.set(`${active.turnId}/${tb.itemId}`, { ...tb, turnId: active.turnId });
          }
          for (const [k, img] of liveProjection.images) {
            images.set(k, img);
          }
        }
        const prevRev = ranges.length ? ranges[ranges.length - 1].revision : '';
        ranges.push({
          id: active.turnId,
          start,
          end: messages.length,
          status: 'running',
          startedAt: active.startedAt,
          revision: `live:${active.turnId}:${messages.length}:${active.liveUpdates.length}`,
          previousRevision: prevRev,
        });
      } else {
        const last = ranges[ranges.length - 1];
        if (last.status !== 'running') {
          last.status = 'running';
          last.revision = `${last.revision}:running`;
        }
        if (active.liveUpdates.length > 0) {
          const liveProjection = buildSnapshotFromAcpUpdates(nativeId, active.liveUpdates);
          const livePlans = liveProjection.messages.filter(
            (msg) => msg.presentation?.kind === 'plan' && msg.presentation.steps?.length,
          );
          if (livePlans.length > 0) {
            const stepKey = (msg: Message) =>
              msg.presentation?.kind === 'plan' ? JSON.stringify(msg.presentation.steps ?? []) : '';
            const diskPlans = messages
              .slice(last.start, last.end)
              .filter((msg) => msg.presentation?.kind === 'plan' && msg.presentation.steps?.length);
            let lastMatchedLiveIdx = -1;
            if (diskPlans.length > 0) {
              const latestDiskKey = stepKey(diskPlans[diskPlans.length - 1]);
              for (let i = livePlans.length - 1; i >= 0; i--) {
                if (stepKey(livePlans[i]) === latestDiskKey) {
                  lastMatchedLiveIdx = i;
                  break;
                }
              }
              if (lastMatchedLiveIdx < 0) {
                const diskKeys = new Set(diskPlans.map(stepKey));
                for (let i = livePlans.length - 1; i >= 0; i--) {
                  if (diskKeys.has(stepKey(livePlans[i]))) {
                    lastMatchedLiveIdx = i;
                    break;
                  }
                }
              }
            }
            const extraLivePlans = livePlans.slice(lastMatchedLiveIdx + 1);
            if (extraLivePlans.length > 0) {
              for (const planMsg of extraLivePlans) {
                messages.push({
                  ...planMsg,
                  turnId: last.id,
                  id: `${last.id}/live-${planMsg.id}`,
                });
              }
              last.end = messages.length;
              last.revision = `${last.revision}:live-plan:${createHash('sha256')
                .update(JSON.stringify(extraLivePlans.map((m) => m.presentation)))
                .digest('base64url')}`;
            }
          }
        }
      }
    }

    return {
      ...snapshot,
      messages,
      ranges,
      toolBodies,
      images,
    };
  }

  async function hydrateInheritedPrefix(
    session: StoredSession,
    local: TranscriptSnapshot,
  ): Promise<TranscriptSnapshot | undefined> {
    const firstStep = local.firstStepIndex;
    if (!firstStep || firstStep <= 0) return undefined;
    const key = `${profile}\0${session.nativeId}\0${firstStep}`;
    const cached = inheritedPrefixes.get(key);
    if (cached) return cached;
    const entry = managed.get(session.nativeId);
    if (entry?.preForkReplay) {
      const prefix = slicePrefixSnapshot(entry.preForkReplay, entry.preForkReplay.ranges.length);
      inheritedPrefixes.set(key, prefix);
      return prefix;
    }
    // Never run session/load while a turn is active on this session (would intercept live updates).
    if (entry?.activeTurn) return undefined;
    try {
      const replayed = await loadReplaySnapshot(session.nativeId, session.cwd || profile);
      const prefixTurns = Math.max(0, replayed.ranges.length - local.ranges.length);
      const prefix = slicePrefixSnapshot(replayed, prefixTurns);
      inheritedPrefixes.set(key, prefix);
      return prefix;
    } catch (error) {
      diagnostics.publish({
        stage: 'fork-prefix',
        code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
      });
      return undefined;
    }
  }

  async function snapshotFor(session: StoredSession): Promise<TranscriptSnapshot> {
    const entry = managed.get(session.nativeId);
    const local = await readTranscriptSnapshot(profile, session.nativeId);
    if (local) {
      const withSubmitted = applySubmittedRequestIds(session.nativeId, local);
      const prefix = await hydrateInheritedPrefix(session, local);
      return prefix ? mergeSnapshots(prefix, withSubmitted) : withSubmitted;
    }

    // Brand-new or freshly forked session currently running its first post-fork turn before
    // transcript_full.jsonl is created:
    if (entry?.activeTurn) {
      const liveOnly = applySubmittedRequestIds(session.nativeId, {
        revision: 'empty',
        bytes: 0,
        messages: [],
        ranges: [],
        toolBodies: new Map(),
        images: new Map(),
      });
      if (entry.preForkReplay) {
        const prefix = slicePrefixSnapshot(entry.preForkReplay, entry.preForkReplay.ranges.length);
        return mergeSnapshots(prefix, liveOnly);
      }
      return liveOnly;
    }

    // Fallback to ACP session/load replay for sessions without transcript_full.jsonl
    // (e.g. zero-turn forked session, failed first turn, or mock RPC).
    const replayed = await loadReplaySnapshot(session.nativeId, session.cwd || profile);
    if (entry?.forked && !entry.preForkReplay) {
      entry.preForkReplay = replayed;
    }
    return applySubmittedRequestIds(session.nativeId, replayed, true);
  }

  async function readDetail(
    nativeId: string,
    selection?: DetailReadOptions | { observe: HistoryObservationRequest },
  ): Promise<NativeObservation> {
    const session = await resolveStoredOrRpcSession(nativeId);
    const [snapshot, writers] = await Promise.all([
      snapshotFor(session),
      checkWriters(profile, [nativeId]),
    ]);
    const [activity, access] = await Promise.all([
      activityFor(session, writers),
      accessFor(session, writers),
    ]);
    const entry = managed.get(nativeId);
    const effectiveSnapshot = alignActiveTurnRanges(snapshot, activity);

    const isObserve = !!selection && 'observe' in selection;
    const readOpts = isObserve ? undefined : selection;

    let messages: Message[];
    let turns: NativeDetail['turns'];
    let historyCursor: NativeDetail['history'];
    let observation: NativeObservation['history'];

    if (isObserve) {
      const observed = observeSnapshot(effectiveSnapshot, selection.observe);
      messages = observed.messages;
      turns = observed.turns;
      observation = observed.observation;
    } else if (readOpts?.recentTurns !== undefined) {
      const page = paginateSnapshot(
        nativeId,
        effectiveSnapshot,
        readOpts.recentTurns,
        undefined,
        readOpts.toolBodies,
      );
      messages = page.messages;
      turns = page.turns;
      historyCursor = page.history;
    } else {
      messages = applyToolBodyMode(
        effectiveSnapshot.messages,
        effectiveSnapshot.toolBodies,
        readOpts?.toolBodies,
      );
      turns = effectiveSnapshot.ranges.map((r) => ({
        id: r.id,
        status: r.status,
        previousRevision: r.previousRevision,
        ...(r.startedAt && { startedAt: r.startedAt }),
        ...(r.completedAt && { completedAt: r.completedAt }),
      }));
    }

    const baseSelection =
      entry?.currentSettings ??
      (snapshot.lastReplyModel
        ? currentSelection(cachedModels?.catalog.models ?? [], snapshot.lastReplyModel)
        : undefined);
    const effectivePermissionMode = entry?.skipPermissions
      ? agyFullAccessModeId
      : entry?.loaded
        ? (baseSelection?.permissionMode ?? entry?.preferredMode)
        : (entry?.preferredMode ?? baseSelection?.permissionMode);
    const replySelection =
      baseSelection || effectivePermissionMode
        ? {
            ...baseSelection,
            ...(effectivePermissionMode && { permissionMode: effectivePermissionMode }),
          }
        : undefined;

    const steer = access.mode === 'reply' && steerTarget(entry);
    const detail: NativeDetail = {
      session: {
        nativeId: session.nativeId,
        title: session.title,
        cwd: session.cwd,
        updatedAt: session.updatedAt,
        activity,
      },
      access,
      messages,
      turns,
      ...(historyCursor && { history: historyCursor }),
      ...(snapshot.lastReplyModel && { lastReplyModel: snapshot.lastReplyModel }),
      ...(replySelection && { replySelection }),
      canReview: (entry?.pendingApprovals.size ?? 0) > 0,
      ...(entry?.activeTurn?.questions.size && {
        pendingQuestions: [...entry.activeTurn.questions.values()].map((q) => q.card),
      }),
      ...(access.mode === 'reply' && !entry?.activeTurn && { canConfigureReply: true }),
      ...(access.mode === 'reply' && !entry?.loaded && { resumesOnSend: true }),
      ...(entry?.activeTurn && { interruptibleTurnId: entry.activeTurn.turnId }),
      ...(steer && { steerableTurnId: steer.turnId }),
    };

    return { detail, ...(observation && { history: observation }) };
  }

  async function applySessionSettings(
    rpc: AgyRpc,
    entry: ManagedSession,
    catalog: ReplyModels | undefined,
    settings?: ReplySettings,
  ) {
    if (!settings) return;
    const resolved = catalog ? resolveAcpSelection(catalog, settings) : settings;
    if (resolved.permissionMode === agyFullAccessModeId) {
      entry.currentSettings = { ...entry.currentSettings, permissionMode: agyFullAccessModeId };
    } else if (
      resolved.permissionMode &&
      resolved.permissionMode !== entry.currentSettings?.permissionMode
    ) {
      await rpc.request(
        'session/set_mode',
        { sessionId: entry.nativeId, modeId: resolved.permissionMode },
        { timeoutMs: 10_000 },
      );
      entry.currentSettings = { ...entry.currentSettings, permissionMode: resolved.permissionMode };
    }
    if (resolved.model && resolved.model !== entry.currentSettings?.model) {
      const raw = await rpc.request(
        'session/set_config_option',
        { sessionId: entry.nativeId, configId: 'model', value: resolved.model },
        { timeoutMs: 10_000 },
      );
      if (raw && typeof raw === 'object' && 'configOptions' in raw) {
        recordAcpModels(raw as AcpSessionInitResult, entry);
      } else {
        entry.currentSettings = { ...entry.currentSettings, model: resolved.model };
      }
    }
    if (resolved.effort && resolved.effort !== entry.currentSettings?.effort) {
      const raw = await rpc.request(
        'session/set_config_option',
        { sessionId: entry.nativeId, configId: 'thought_level', value: resolved.effort },
        { timeoutMs: 10_000 },
      );
      if (raw && typeof raw === 'object' && 'configOptions' in raw) {
        recordAcpModels(raw as AcpSessionInitResult, entry);
      } else {
        entry.currentSettings = { ...entry.currentSettings, effort: resolved.effort };
      }
    }
  }

  async function launchPromptTurn(
    rpc: AgyRpc,
    entry: ManagedSession,
    text: string,
    images: readonly ReplyImage[],
    baseTurnCount: number,
    localBaseAnchored: boolean,
    requestId?: string,
    onStream?: (update: NativeStreamUpdate) => void,
  ): Promise<Receipt> {
    clearIdleTimer(entry);
    const turnId = `turn-${baseTurnCount}-${randomUUID().slice(0, 8)}`;
    const startedAt = new Date().toISOString();
    const trimmedUserText = text.trim();
    const submittedTurn: SubmittedTurn | undefined =
      requestId || onStream
        ? {
            baseTurnCount,
            localBaseAnchored,
            requestId,
            userTextHash: trimmedUserText ? textDigest(trimmedUserText) : '',
            hasUserImages: images.length > 0,
            extraTurns: 0,
            steers: [],
            segments: [],
          }
        : undefined;
    const turn: ActiveTurn = {
      turnId,
      rpc,
      questions: new Map(),
      requestId,
      userText: text,
      userImages: [...images],
      baseTurnCount,
      localBaseAnchored,
      steers: [],
      startedAt,
      onStream,
      closedStreams: new Set(),
      streamSegmentSeq: 0,
      submittedTurn,
      streamedById: new Map(),
      liveAccumulated: new Map(),
      livePhases: new Map(),
      liveChanged: new Set(),
      liveSegmentIndex: 0,
      seenToolCallIds: new Set(),
      liveUpdates: [],
      admitted: false,
    };
    entry.activeTurn = turn;
    entry.updatedAt = startedAt;
    if (submittedTurn) {
      entry.submittedTurns.set(baseTurnCount, submittedTurn);
    }

    publish({
      nativeId: entry.nativeId,
      scope: 'messages',
      changedTurn: turnId,
      transition: { type: 'turn.started', turnId },
    });

    const admission = new Promise<string | undefined>((resolveAdmit, rejectAdmit) => {
      turn.admitResolve = resolveAdmit;
      turn.admitReject = rejectAdmit;
    });

    let immediateFailure: unknown;
    const promptPromise = rpc.request(
      'session/prompt',
      buildAcpPromptParams(entry.nativeId, text, images),
    );

    // Background completion handler — runs until ACP finishes/cancels/errors this turn.
    promptPromise.then(
      (raw) => {
        const result = acpPromptResult.safeParse(raw);
        const stopReason = result.success ? result.data.stopReason : 'end_turn';
        const cancelled = stopReason === 'cancelled' || stopReason === 'canceled';
        entry.updatedAt = new Date().toISOString();
        return finishPromptTurn(entry, turn, cancelled ? 'turn.interrupted' : 'turn.completed');
      },
      (error) => {
        immediateFailure = error;
        return finishPromptTurn(entry, turn, 'turn.failed', error);
      },
    );

    // Wait briefly for first ACP event, immediate completion/rejection, or settle window.
    const settleTimer = setTimeout(() => {
      if (!turn.admitted) {
        turn.admitted = true;
        turn.admitResolve?.();
      }
    }, 180);
    settleTimer.unref();

    try {
      const admittedTurnId = await admission;
      if (immediateFailure) throw immediateFailure;
      const persistedTurnId =
        admittedTurnId ?? (await resolvePersistedTurnSpan(entry, turn))?.initialTurnId;
      return {
        nativeId: entry.nativeId,
        ...(persistedTurnId && { turnId: persistedTurnId }),
        ...(requestId && { clientMessageId: requestId }),
      };
    } finally {
      clearTimeout(settleTimer);
    }
  }

  return {
    agent: 'agy',
    supportsTurnDelivery: true,
    supportsImageInput: true,
    supportsPierMcp: !!mcp,
    forkRequiresPrompt: false,
    pierMcpAccess: (nativeId) => mcp?.access(nativeId),
    async permissionModes() {
      return agyPermissionModes;
    },
    async createModels(_cwd: string) {
      return discoverModels();
    },
    async replyModels(nativeId: string) {
      const session = await resolveStoredOrRpcSession(nativeId);
      const writers = await checkWriters(profile, [nativeId]);
      const access = await accessFor(session, writers);
      if (access.mode === 'read-only') {
        throw new PierError('session_read_only', access.reason, 409);
      }
      const entry = managed.get(nativeId);
      if (entry?.activeTurn) {
        throw new PierError(
          'reply_settings_unavailable',
          '模型和思考深度可在开始新一轮时设置。',
          409,
        );
      }
      const local = await readTranscriptSnapshot(profile, nativeId).catch(() => undefined);
      const catalog = await discoverModels(entry?.currentSettings?.model ?? local?.lastReplyModel);
      const effectivePermissionMode = entry?.skipPermissions
        ? agyFullAccessModeId
        : entry?.loaded
          ? (entry?.currentSettings?.permissionMode ?? entry?.preferredMode)
          : (entry?.preferredMode ?? entry?.currentSettings?.permissionMode);
      if (entry?.currentSettings || effectivePermissionMode) {
        return {
          ...catalog,
          current: {
            ...catalog.current,
            ...entry?.currentSettings,
            ...(effectivePermissionMode && { permissionMode: effectivePermissionMode }),
          },
        };
      }
      return catalog;
    },
    async list(reportIssue?: (error: PierError) => void, scan?: CatalogScan) {
      let stored = await listStoredSessions(profile);
      if (!stored) {
        if (options.rpc || scan === 'reconcile') {
          try {
            stored = await listFromRpc();
          } catch (error) {
            const err =
              error instanceof PierError
                ? error
                : new PierError('agy_unavailable', '无法读取 Agy CLI 会话列表。', 503);
            if (!reportIssue) throw err;
            reportIssue(err);
            stored = [];
          }
        } else {
          stored = [];
        }
      }

      const byId = new Map<string, StoredSession>();
      for (const item of stored) byId.set(item.nativeId, item);
      for (const entry of managed.values()) {
        const existing = byId.get(entry.nativeId);
        if (!existing) {
          byId.set(entry.nativeId, {
            nativeId: entry.nativeId,
            title: entry.title,
            cwd: entry.cwd,
            updatedAt: entry.updatedAt,
          });
        } else {
          byId.set(entry.nativeId, {
            ...existing,
            title: entry.title || existing.title,
            cwd: existing.cwd || entry.cwd,
            updatedAt: entry.updatedAt > existing.updatedAt ? entry.updatedAt : existing.updatedAt,
          });
        }
      }

      const all = [...byId.values()];
      const writers = await checkWriters(
        profile,
        all.map((s) => s.nativeId),
      );
      return Promise.all(
        all.map(
          async (session): Promise<NativeSession> => ({
            nativeId: session.nativeId,
            title: session.title,
            cwd: session.cwd,
            updatedAt: session.updatedAt,
            activity: await activityFor(session, writers),
          }),
        ),
      );
    },
    async locate(nativeId: string) {
      const session = await resolveStoredOrRpcSession(nativeId);
      return { nativeId: session.nativeId, cwd: session.cwd };
    },
    async lookup(nativeId: string) {
      const session = await resolveStoredOrRpcSession(nativeId);
      const writers = await checkWriters(profile, [nativeId]);
      return {
        nativeId: session.nativeId,
        title: session.title,
        cwd: session.cwd,
        updatedAt: session.updatedAt,
        activity: await activityFor(session, writers),
      };
    },
    async read(nativeId: string, readOptions?: DetailReadOptions) {
      return (await readDetail(nativeId, readOptions)).detail;
    },
    async readObserved(nativeId: string, request: HistoryObservationRequest) {
      return readDetail(nativeId, { observe: request });
    },
    async readHistory(nativeId: string, request: HistoryRequest): Promise<NativeHistoryPage> {
      const session = await resolveStoredOrRpcSession(nativeId);
      const snapshot = await snapshotFor(session);
      return buildHistoryPage({ nativeId: session.nativeId, cwd: session.cwd }, snapshot, request);
    },
    async readToolBody(nativeId: string, ref: ToolBodyRef): Promise<NativeToolBody> {
      const session = await resolveStoredOrRpcSession(nativeId);
      const snapshot = await snapshotFor(session);
      return resolveStoredToolBody({ nativeId: session.nativeId, cwd: session.cwd }, snapshot, ref);
    },
    async readImage(nativeId: string, key: string): Promise<Uint8Array> {
      const session = await resolveStoredOrRpcSession(nativeId);
      const snapshot = await snapshotFor(session);
      return readStoredImage(profile, nativeId, snapshot, key);
    },
    async create(cwd, text, images = [], settings, creation) {
      validateModeId(settings?.permissionMode);
      let catalog: ReplyModels | undefined;
      if (settings?.model || settings?.effort) {
        catalog = await discoverModels();
        validateReplySettings(catalog, settings, images.length > 0);
      }
      const mcpAccess = creation?.pierMcp;
      if (mcpAccess && !mcp) {
        throw new PierError('pier_mcp_unavailable', '当前 Agy CLI 来源未配置 Pier MCP。', 409);
      }
      const mcpServers = toAcpMcpServers(mcpAccess ? mcp!.servers(mcpAccess) : undefined);
      const wantBypass = settings?.permissionMode === agyFullAccessModeId;
      const rpc = await openRpc(wantBypass);
      const rawNew = await rpc.request('session/new', { cwd, mcpServers }, { timeoutMs: 25_000 });
      const created = decodeAcp(acpSessionInitResult, rawNew, 'session/new');
      const nativeId = created.sessionId;
      if (!nativeId) {
        throw new PierError('agy_protocol', 'Agy CLI 未返回新会话标识。', 502);
      }

      if (mcpAccess) mcp!.remember(nativeId, mcpAccess);
      const now = new Date().toISOString();
      const entry = getOrCreateManaged({
        nativeId,
        cwd,
        title: text.trim().slice(0, 80),
        updatedAt: now,
      });
      entry.loaded = true;
      entry.rpc = rpc;
      entry.skipPermissions = wantBypass;
      if (settings?.permissionMode) entry.preferredMode = settings.permissionMode;
      entry.mcpAccess = mcpAccess;
      const acpCatalog = recordAcpModels(created, entry);

      await applySessionSettings(
        rpc,
        entry,
        acpCatalog.models.length ? acpCatalog : catalog,
        settings,
      );

      const receipt = await launchPromptTurn(
        rpc,
        entry,
        text,
        images,
        0,
        true,
        creation?.requestId,
        creation?.onStream && ((update) => creation.onStream!(nativeId, update)),
      );
      publish({ nativeId, scope: 'session' });
      return receipt;
    },
    async fork(nativeId, forkOptions) {
      const sourceSession = await resolveStoredOrRpcSession(nativeId);
      const cwd = await originalDirectory(sourceSession.cwd);
      if (!cwd) {
        throw new PierError('invalid_directory', '原会话的工作目录不可访问，无法 Fork。', 409);
      }
      const { text, images = [], settings, pierMcp, requestId, onStream } = forkOptions;
      validateModeId(settings?.permissionMode);
      let catalog: ReplyModels | undefined;
      if (settings?.model || settings?.effort) {
        catalog = await discoverModels(managed.get(nativeId)?.currentSettings?.model);
        validateReplySettings(catalog, settings, images.length > 0);
      }
      const inheritedMcp = pierMcp ?? mcp?.access(nativeId);
      if (inheritedMcp && !mcp) {
        throw new PierError('pier_mcp_unavailable', '当前 Agy CLI 来源未配置 Pier MCP。', 409);
      }
      const mcpServers = toAcpMcpServers(inheritedMcp ? mcp!.servers(inheritedMcp) : undefined);
      const wantBypass = settings?.permissionMode === agyFullAccessModeId;
      const rpc = await openRpc(wantBypass);
      if (rpc.supportsFork === false) {
        throw new PierError(
          'fork_unavailable',
          '当前本机 Agy CLI 版本不支持原生 session/fork，请升级 agy CLI。',
          409,
        );
      }
      const rawFork = await rpc.request(
        'session/fork',
        { sessionId: nativeId, cwd, mcpServers },
        { timeoutMs: 25_000 },
      );
      const forked = decodeAcp(acpSessionInitResult, rawFork, 'session/fork');
      const forkedId = forked.sessionId;
      if (!forkedId) {
        throw new PierError('agy_protocol', 'Agy CLI Fork 未返回新会话标识。', 502);
      }
      if (forkedId === nativeId) {
        throw new PierError('agy_protocol', 'Agy CLI Fork 未生成独立的新会话标识。', 502);
      }

      if (inheritedMcp) mcp!.remember(forkedId, inheritedMcp);
      const now = new Date().toISOString();
      const entry = getOrCreateManaged({
        nativeId: forkedId,
        cwd,
        title: sourceSession.title || (text?.trim().slice(0, 80) ?? ''),
        updatedAt: now,
      });
      entry.loaded = true;
      entry.forked = true;
      entry.rpc = rpc;
      entry.skipPermissions = wantBypass;
      if (settings?.permissionMode) entry.preferredMode = settings.permissionMode;
      entry.mcpAccess = inheritedMcp;
      const acpCatalog = recordAcpModels(forked, entry);

      try {
        await applySessionSettings(
          rpc,
          entry,
          acpCatalog.models.length ? acpCatalog : catalog,
          settings,
        );
      } catch (error) {
        publish({ nativeId: forkedId, scope: 'session' });
        scheduleIdleClose(entry);
        throw error;
      }

      if (!text?.trim() && !images.length) {
        publish({ nativeId: forkedId, scope: 'session' });
        scheduleIdleClose(entry);
        return { nativeId: forkedId };
      }

      const receipt = await launchPromptTurn(
        rpc,
        entry,
        text ?? '',
        images,
        0,
        true,
        requestId,
        onStream && ((update) => onStream(forkedId, update)),
      );
      publish({ nativeId: forkedId, scope: 'session' });
      return receipt;
    },
    async send(nativeId, text, images = [], settings, context) {
      if (context?.delivery?.mode === 'queue') {
        throw new PierError('queue_unavailable', 'Agy CLI 不支持排队发送。', 409);
      }
      const session = context?.delivery
        ? managed.get(nativeId)
        : await resolveStoredOrRpcSession(nativeId);
      if (!session) throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
      validateModeId(settings?.permissionMode);
      const writers = await checkWriters(profile, [nativeId]);
      const access = await accessFor(session, writers);
      if (access.mode === 'read-only') {
        throw new PierError('session_read_only', access.reason, 409);
      }

      if (context?.delivery?.mode === 'steer') {
        const entry = managed.get(nativeId);
        const turn = steerTarget(entry);
        if (!entry || !turn || turn.turnId !== context.delivery.turnId) {
          throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
        }
        if (settings) {
          throw new PierError('reply_settings_unavailable', '引导当前轮次时不能修改设置。', 409);
        }
        // A second prompt steers the existing turn. Only its original request owns completion,
        // streams, questions and the first user message's history identity.
        let result: unknown;
        try {
          result = await turn.rpc.request(
            'session/prompt',
            buildAcpPromptParams(nativeId, text, images),
            {
              timeoutMs: 3_000,
            },
          );
        } catch (error) {
          if (
            error instanceof PierError &&
            !['agy_timeout', 'agy_disconnected'].includes(error.code)
          ) {
            throw error;
          }
          throw new PierError('delivery_unknown', '未确认引导消息是否送达，请核对原会话。', 502);
        }
        if (asObject(result).stopReason !== 'end_turn') {
          throw new PierError('delivery_unknown', 'Agy CLI 未确认引导消息，请核对原会话。', 502);
        }
        const steerEntry: SubmittedSteer = {
          ...(context.requestId && { requestId: context.requestId }),
          text,
          hasImages: images.length > 0,
        };
        turn.steers.push(steerEntry);
        if (!turn.submittedTurn && context.requestId) {
          const trimmedInitial = turn.userText.trim();
          const submitted: SubmittedTurn = {
            baseTurnCount: turn.baseTurnCount,
            localBaseAnchored: turn.localBaseAnchored,
            userTextHash: trimmedInitial ? textDigest(trimmedInitial) : '',
            hasUserImages: turn.userImages.length > 0,
            extraTurns: 0,
            steers: [],
            segments: [],
          };
          turn.submittedTurn = submitted;
          entry.submittedTurns.set(turn.baseTurnCount, submitted);
        }
        if (turn.submittedTurn) {
          turn.submittedTurn.extraTurns++;
          turn.submittedTurn.steers.push(steerEntry);
        }
        publish({ nativeId, scope: 'messages', changedTurn: turn.turnId });
        return {
          nativeId,
          turnId: turn.turnId,
          ...(context.requestId && { clientMessageId: context.requestId }),
        };
      }
      const entry = getOrCreateManaged(session);
      if (entry.activeTurn?.questions.size) {
        throw new PierError('session_read_only', 'Agy CLI 正在等待回答。', 409);
      }
      if (entry.activeTurn) {
        throw new PierError(
          'send_in_progress',
          '原 Agy CLI 会话当前正在执行，请等待本轮结束或中断后再发送。',
          409,
        );
      }

      let catalog: ReplyModels | undefined;
      if (settings?.model || settings?.effort) {
        catalog = await discoverModels(entry.currentSettings?.model);
        validateReplySettings(catalog, settings, images.length > 0);
      }

      // Re-verify writer lock immediately before resuming to avoid racing an interactive terminal.
      const freshWriters = await checkWriters(profile, [nativeId]);
      const freshAccess = await accessFor(session, freshWriters);
      if (freshAccess.mode === 'read-only') {
        throw new PierError('session_read_only', freshAccess.reason, 409);
      }

      const localBefore = await readTranscriptSnapshot(profile, nativeId).catch(() => undefined);
      const localBaseAnchored = Boolean(localBefore);
      const nextSubmittedTurnIdx = entry.submittedTurns.size
        ? Math.max(
            ...[...entry.submittedTurns.values()].map((t) => t.baseTurnCount + 1 + t.extraTurns),
          )
        : 0;
      const baseTurnCount = localBefore ? localBefore.ranges.length : nextSubmittedTurnIdx;

      const requestedMode = settings?.permissionMode;
      const effectiveMode =
        requestedMode ?? entry.preferredMode ?? entry.currentSettings?.permissionMode;
      const wantBypass = effectiveMode === agyFullAccessModeId;
      const slot = slotFor(wantBypass);
      let acquired = await slot.acquire();
      let rpc = acquired.rpc;
      const mcpAccess = mcp?.access(nativeId);
      if (
        !entry.loaded ||
        entry.mcpAccess !== mcpAccess ||
        entry.rpc !== rpc ||
        Boolean(entry.skipPermissions) !== wantBypass
      ) {
        if (entry.loaded) {
          await unloadSession(entry);
        }
        const prevSkip = entry.skipPermissions;
        // Set skipPermissions BEFORE session/resume so mid-resume current_mode_update /
        // permission notifications cannot downgrade a full-access session back to 'default'.
        entry.skipPermissions = wantBypass;
        const mcpServers = toAcpMcpServers(mcpAccess ? mcp!.servers(mcpAccess) : undefined);
        const resumeOn = async (targetRpc: AgyRpc) => {
          const rawResume = await targetRpc.request(
            'session/resume',
            { sessionId: nativeId, cwd: session.cwd, mcpServers },
            { timeoutMs: 25_000 },
          );
          return decodeAcp(acpSessionInitResult, rawResume, 'session/resume');
        };
        let resumed: AcpSessionInitResult;
        try {
          try {
            resumed = await resumeOn(rpc);
          } catch (error) {
            if (
              acquired.reused &&
              !options.rpc &&
              !closed &&
              error instanceof PierError &&
              error.code === 'agy_disconnected'
            ) {
              slot.invalidate(rpc);
              acquired = await slot.acquire();
              rpc = acquired.rpc;
              resumed = await resumeOn(rpc);
            } else {
              throw error;
            }
          }
        } catch (error) {
          entry.skipPermissions = prevSkip;
          throw error;
        }
        entry.loaded = true;
        entry.rpc = rpc;
        entry.mcpAccess = mcpAccess;
        const acpCatalog = recordAcpModels(resumed, entry);
        if (acpCatalog.models.length) catalog = acpCatalog;
        if (
          !acpCatalog.current?.permissionMode &&
          !entry.skipPermissions &&
          entry.currentSettings
        ) {
          const { permissionMode: _stale, ...rest } = entry.currentSettings;
          entry.currentSettings = rest;
        }
      }
      if (effectiveMode) entry.preferredMode = effectiveMode;

      const effectiveSettings =
        effectiveMode && !settings?.permissionMode
          ? { ...settings, permissionMode: effectiveMode }
          : settings;
      await applySessionSettings(rpc, entry, catalog, effectiveSettings);

      return launchPromptTurn(
        rpc,
        entry,
        text,
        images,
        baseTurnCount,
        localBaseAnchored,
        context?.requestId,
        context?.onStream,
      );
    },
    async interrupt(nativeId: string, turnId: string) {
      const entry = managed.get(nativeId);
      if (!entry?.activeTurn || entry.activeTurn.turnId !== turnId) {
        throw new PierError('turn_changed', '该轮次已结束或执行端已变更。', 409);
      }
      const rpc = entry.rpc ?? (await openRpc(Boolean(entry.skipPermissions)));
      if (!rpc.notify) {
        throw new PierError('agy_protocol', '当前 Agy CLI 连接不支持发送中断通知。', 502);
      }
      const { questions } = entry.activeTurn;
      rpc.notify('session/cancel', { sessionId: nativeId });
      if (questions.size) {
        const ids = [...questions.keys()];
        questions.clear();
        publish({ nativeId, scope: 'session' });
        for (const id of ids) rpc.respond?.(id, { action: 'cancel' });
      }
    },
    async answerQuestion(nativeId, response) {
      const entry = managed.get(nativeId);
      const questions = entry?.activeTurn?.questions;
      const match = questions && [...questions].find(([, q]) => q.card.key === response.key);
      validateQuestionResponse(match?.[1].card, response);
      if (!match || !questions || !entry?.rpc?.respond) {
        throw new PierError('agy_disconnected', 'Agy CLI 连接已断开。', 503);
      }
      const [id, question] = match;
      entry.rpc.respond(id, agyQuestionResult(question, response));
      questions.delete(id);
      publish({ nativeId, scope: 'session' });
    },
    async inspectApprovals(nativeId: string): Promise<Approval[]> {
      await resolveStoredOrRpcSession(nativeId);
      const entry = managed.get(nativeId);
      if (!entry?.pendingApprovals.size) return [];
      return [...entry.pendingApprovals.values()].map((item) => item.card);
    },
    async decideApproval(nativeId: string, key: string, decision: Decision) {
      const entry = managed.get(nativeId);
      const pending = entry?.pendingApprovals.get(key);
      if (!entry || !pending || !pending.optionFor[decision]) {
        throw new PierError('approval_stale', '该会话的原生审批已结束或执行实例已变更。', 409);
      }
      const rpc = entry.rpc ?? (await openRpc(Boolean(entry.skipPermissions)));
      if (!rpc.respond) {
        throw new PierError('agy_protocol', '当前 Agy CLI 连接无法提交审批决定。', 503);
      }
      entry.pendingApprovals.delete(key);
      rpc.respond(pending.requestId, {
        outcome: { outcome: 'selected', optionId: pending.optionFor[decision] },
      });
      publish({ nativeId, scope: 'session' });
    },
    async observe(listener: (hint: NativeChange) => void) {
      listeners.add(listener);
      let stopFiles: (() => void) | undefined;
      if (options.watchFiles !== false) {
        try {
          stopFiles = await watchAgyFiles(profile, (change) => {
            const entry = managed.get(change.nativeId);
            if (entry?.activeTurn?.activeStream) {
              void readTranscriptSnapshot(profile, change.nativeId)
                .then((local) => {
                  if (!closed && local && entry.activeTurn?.activeStream) {
                    reconcileSubmittedTurns(entry, local.messages, local.ranges, false, false);
                  }
                })
                .catch(() => {})
                .finally(() => {
                  if (!closed) publish(change);
                });
              return;
            }
            publish(change);
          });
        } catch (error) {
          diagnostics.publish({
            stage: 'watch',
            code: error instanceof Error && 'code' in error ? String(error.code) : 'unavailable',
          });
        }
      }
      return () => {
        listeners.delete(listener);
        stopFiles?.();
      };
    },
    async close() {
      closed = true;
      listeners.clear();
      for (const entry of managed.values()) {
        clearIdleTimer(entry);
        if (entry.activeTurn?.liveTimer) {
          clearTimeout(entry.activeTurn.liveTimer);
          entry.activeTurn.liveTimer = undefined;
        }
        if (entry.activeTurn && !entry.activeTurn.admitted) {
          entry.activeTurn.admitted = true;
          entry.activeTurn.admitReject?.(
            new PierError('agy_disconnected', 'Agy CLI 适配器已关闭。', 503),
          );
        }
      }
      await Promise.all([standardSlot.close(), bypassSlot.close()]);
      managed.clear();
      inheritedPrefixes.clear();
    },
  };
}

import { createHash, type Hash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { Message, TurnSummary } from '@ai-pier/core';
import {
  hasRangeSettledFinalAnswer,
  hasRangeTerminalEvidence,
  mapTerminalRangeStatus,
  parseTurnNumber,
  type PendingColdTail,
  type SessionWatermarkSeed,
  type TerminalTurnTransitionType,
} from './app-turn-lifecycle.ts';
import type { NativeErrorStep } from './native-errors.ts';
import type { TranscriptSnapshot } from './store.ts';
import { projectRowSegment, type RawTranscriptRow } from './transcript.ts';
import {
  advanceTurnBoundary,
  INITIAL_TURN_BOUNDARY_STATE,
  type TurnBoundaryState,
} from './transcript-turn-boundary.ts';
import { captureBoundarySamples } from './transcript-turn-index.ts';

export const WATERMARK_PARSER_VERSION = 1;
export const WATERMARK_STREAM_CHUNK_BYTES = 256 * 1024;
export const WATERMARK_STREAM_MAX_LINE_BYTES = 2 * 1024 * 1024;
export const WATERMARK_MAX_OPEN_ROWS = 64;
export const WATERMARK_MAX_OPEN_ROW_BYTES = 2 * 1024 * 1024;

export interface PersistedTurnFacts {
  id: string;
  status: TurnSummary['status'];
  hasTerminalEvidence: boolean;
  hasSettledFinalAnswer: boolean;
  terminalType?: TerminalTurnTransitionType;
  revision?: string;
  messageCount: number;
}

export interface PersistedWatermarkRecord {
  version: number;
  profile: string;
  nativeId: string;
  dev: string;
  ino: string;
  size: number;
  mtimeNs: string;
  ctimeNs: string;
  errorsRevision: string;
  headSampleHex: string;
  tailSampleHex: string;
  isFullTranscript: boolean;
  prefixRangeCount: number;
  prefixHighestTurnNumber: number;
  prefixTailId?: string;
  prefixLastTerminal?: { turnId: string; type: TerminalTurnTransitionType };
  trailingTurn?: PersistedTurnFacts;
}

export function buildPersistedRecordFromSnapshot(
  profile: string,
  nativeId: string,
  info: BigIntStats,
  errorsRevision: string,
  samples: { headSample: Buffer; tailSample: Buffer },
  snapshot: Pick<TranscriptSnapshot, 'messages' | 'ranges'>,
  isFullTranscript: boolean,
): PersistedWatermarkRecord {
  const diskRanges = snapshot.ranges;
  let prefixRangeCount = 0;
  let prefixHighestTurnNumber = -1;
  let prefixTailId: string | undefined;
  let prefixLastTerminal: { turnId: string; type: TerminalTurnTransitionType } | undefined;

  const prefixEnd = Math.max(0, diskRanges.length - 1);
  for (let i = 0; i < prefixEnd; i++) {
    const range = diskRanges[i];
    const terminalType = mapTerminalRangeStatus(range.status);
    const isTerminal =
      terminalType !== undefined &&
      hasRangeTerminalEvidence(range, snapshot.messages, terminalType, { isTrailing: false });
    prefixRangeCount = i + 1;
    prefixTailId = range.id;
    const num = parseTurnNumber(range.id);
    if (num !== undefined && num > prefixHighestTurnNumber) prefixHighestTurnNumber = num;
    if (isTerminal) prefixLastTerminal = { turnId: range.id, type: terminalType };
  }

  let trailingTurn: PersistedTurnFacts | undefined;
  const lastRange = diskRanges.at(-1);
  if (lastRange) {
    const terminalType = mapTerminalRangeStatus(lastRange.status);
    const hasTerminalEvidence =
      terminalType !== undefined &&
      hasRangeTerminalEvidence(lastRange, snapshot.messages, terminalType, { isTrailing: true });
    const hasSettledFinalAnswer = hasRangeSettledFinalAnswer(lastRange, snapshot.messages);
    trailingTurn = {
      id: lastRange.id,
      status: lastRange.status,
      hasTerminalEvidence,
      hasSettledFinalAnswer,
      ...(terminalType && { terminalType }),
      revision: lastRange.revision,
      messageCount: lastRange.end - lastRange.start,
    };
  }

  return {
    version: WATERMARK_PARSER_VERSION,
    profile,
    nativeId,
    dev: info.dev.toString(),
    ino: info.ino.toString(),
    size: Number(info.size),
    mtimeNs: info.mtimeNs.toString(),
    ctimeNs: info.ctimeNs.toString(),
    errorsRevision,
    headSampleHex: samples.headSample.toString('hex'),
    tailSampleHex: samples.tailSample.toString('hex'),
    isFullTranscript,
    prefixRangeCount,
    prefixHighestTurnNumber,
    ...(prefixTailId !== undefined && { prefixTailId }),
    ...(prefixLastTerminal && { prefixLastTerminal }),
    ...(trailingTurn && { trailingTurn }),
  };
}

export function deriveSeedFromRecord(
  record: PersistedWatermarkRecord,
  initiallyActive: boolean,
): SessionWatermarkSeed {
  let highestNum = record.prefixHighestTurnNumber;
  let contiguous = record.prefixRangeCount;
  let tailId = record.prefixTailId;
  let lastTerminal = record.prefixLastTerminal;
  let pendingColdTail: PendingColdTail | undefined;

  const trailing = record.trailingTurn;
  if (trailing && trailing.hasTerminalEvidence && trailing.terminalType) {
    if (initiallyActive) {
      if (trailing.revision !== undefined) {
        pendingColdTail = {
          turnId: trailing.id,
          revision: trailing.revision,
          messageCount: trailing.messageCount,
        };
      }
    } else {
      contiguous += 1;
      tailId = trailing.id;
      const num = parseTurnNumber(trailing.id);
      if (num !== undefined && num > highestNum) highestNum = num;
      lastTerminal = { turnId: trailing.id, type: trailing.terminalType };
    }
  }

  return {
    watermarkTurnNumber: highestNum,
    ...(record.isFullTranscript && { watermarkRangeCount: contiguous }),
    ...(tailId !== undefined && { watermarkTailId: tailId }),
    ...(lastTerminal && { lastTerminalTurn: lastTerminal }),
    ...(pendingColdTail && { pendingColdTail }),
  };
}

interface StreamingTurnAccumulator {
  turnId: string;
  status: TurnSummary['status'];
  completedAt?: string;
  messageCount: number;
  hasNonUserOutput: boolean;
  hasTrailingRunningTool: boolean;
  hasSettledFinalAnswer: boolean;
  hashesByStatus: Map<TurnSummary['status'], Hash>;
}

function createTurnAccumulator(turnId: string): StreamingTurnAccumulator {
  return {
    turnId,
    status: 'completed',
    messageCount: 0,
    hasNonUserOutput: false,
    hasTrailingRunningTool: false,
    hasSettledFinalAnswer: false,
    hashesByStatus: new Map(),
  };
}

function isTerminalFinalAnswer(message: Message): boolean {
  return (
    message.role === 'assistant' &&
    message.presentation?.kind !== 'reasoning' &&
    message.presentation?.kind !== 'plan' &&
    message.presentation?.kind !== 'notice' &&
    message.presentation?.kind !== 'tool' &&
    (message.phase === 'final_answer' ||
      (message.phase === undefined && message.nativeType !== 'thinking'))
  );
}

function isSettledFinalAnswerMessage(message: Message): boolean {
  return (
    !message.provisional &&
    message.role === 'assistant' &&
    message.phase === 'final_answer' &&
    message.text.trim().length > 0 &&
    message.presentation?.kind !== 'reasoning' &&
    message.presentation?.kind !== 'plan' &&
    message.presentation?.kind !== 'notice' &&
    message.presentation?.kind !== 'tool'
  );
}

function isPlannerWithToolCalls(row: RawTranscriptRow): boolean {
  return (
    row.type === 'PLANNER_RESPONSE' && Array.isArray(row.tool_calls) && row.tool_calls.length > 0
  );
}

/**
 * Fixed-chunk (256 KiB) streaming full-file watermark scanner. Never retains earlier
 * rows, messages, or tool bodies in memory; keeps only compact boundary evidence and
 * rolling SHA-256 hashes for the single trailing turn when requested.
 */
export async function streamFullWatermarkRecord(
  handle: FileHandle,
  profile: string,
  nativeId: string,
  info: BigIntStats,
  errorsRevision: string,
  nativeErrors: readonly NativeErrorStep[],
  trackTrailingRevision: boolean,
  reserveBytes?: (bytes: number) => Promise<void>,
): Promise<
  | { kind: 'ok'; record: PersistedWatermarkRecord }
  | { kind: 'corrupt'; error: unknown }
  | { kind: 'budget_exceeded'; reason: 'line_limit' | 'open_rows_limit'; bytes: number }
> {
  const size = Number(info.size);
  const chunkSize = Math.min(WATERMARK_STREAM_CHUNK_BYTES, size);
  const readBuf = Buffer.allocUnsafe(chunkSize);

  let rowOffset = 0;
  let errorCursor = 0;
  let firstStepIndex: number | undefined;
  let boundaryState: TurnBoundaryState = { ...INITIAL_TURN_BOUNDARY_STATE };
  let currentTurnId = 'turn-0';
  let currentMeta:
    | { status: TurnSummary['status']; startedAt?: string; completedAt?: string }
    | undefined;
  let currentAcc = createTurnAccumulator(currentTurnId);
  let openRows: RawTranscriptRow[] = [];
  let openRowBytes = 0;
  let reservedBytes = chunkSize;

  const syncBudget = async (bufferedBytes: number) => {
    if (!reserveBytes) return;
    const target = chunkSize + bufferedBytes;
    if (target !== reservedBytes) {
      reservedBytes = target;
      await reserveBytes(target);
    }
  };

  let prefixRangeCount = 0;
  let prefixHighestTurnNumber = -1;
  let prefixTailId: string | undefined;
  let prefixLastTerminal: { turnId: string; type: TerminalTurnTransitionType } | undefined;

  const ensureHash = (status: TurnSummary['status']): Hash => {
    let hash = currentAcc.hashesByStatus.get(status);
    if (!hash) {
      hash = createHash('sha256').update(JSON.stringify([currentAcc.turnId, status]) + '\n');
      currentAcc.hashesByStatus.set(status, hash);
    }
    return hash;
  };

  const foldMessages = (messages: readonly Message[]) => {
    if (messages.length === 0) return;
    if (trackTrailingRevision && currentAcc.messageCount === 0) {
      ensureHash('completed');
      ensureHash('failed');
      ensureHash('interrupted');
      ensureHash('running');
      ensureHash('unknown');
    }
    for (const msg of messages) {
      currentAcc.messageCount += 1;
      if (trackTrailingRevision) {
        const serialized = JSON.stringify(msg) + '\n';
        for (const hash of currentAcc.hashesByStatus.values()) {
          hash.update(serialized);
        }
      }
      if (msg.provisional) continue;
      if (isSettledFinalAnswerMessage(msg)) {
        currentAcc.hasSettledFinalAnswer = true;
      } else if (msg.role !== 'user') {
        currentAcc.hasSettledFinalAnswer = false;
      }
      if (msg.nativeType === 'systemWakeup') continue;
      if (msg.presentation?.kind === 'tool' && msg.presentation.status === 'running') {
        currentAcc.hasNonUserOutput = true;
        currentAcc.hasTrailingRunningTool = true;
        continue;
      }
      if (msg.role !== 'user') {
        currentAcc.hasNonUserOutput = true;
        if (isTerminalFinalAnswer(msg)) {
          currentAcc.hasTrailingRunningTool = false;
        }
      }
    }
  };

  const projectBatch = (
    batch: readonly RawTranscriptRow[],
    beforeState: TurnBoundaryState,
    finalErrorCutoffStep?: number,
    closeTrailingRunningTurn = false,
  ) => {
    if (batch.length === 0 && finalErrorCutoffStep === undefined && !closeTrailingRunningTurn) {
      return;
    }
    const projected = projectRowSegment({
      nativeId,
      rows: batch,
      rowOffset,
      initialTurnId: currentTurnId,
      initialTurnMeta: currentMeta,
      initialFirstStepIndex: firstStepIndex,
      initialErrorCursor: errorCursor,
      initialBoundaryState: beforeState,
      nativeErrors,
      finalErrorCutoffStep,
      closeTrailingRunningTurn,
    });
    currentMeta = projected.turnMeta.get(currentTurnId) ?? currentMeta;
    if (firstStepIndex === undefined && projected.firstStepIndex !== undefined) {
      firstStepIndex = projected.firstStepIndex;
    }
    rowOffset += batch.length;
    errorCursor = projected.errorCursor;
    if (currentMeta) {
      currentAcc.status = currentMeta.status;
      currentAcc.completedAt = currentMeta.completedAt;
    }
    foldMessages(projected.messages);
  };

  const flushOpen = (finalErrorCutoffStep?: number, closeTrailingRunningTurn = false) => {
    if (openRows.length === 0 && finalErrorCutoffStep === undefined && !closeTrailingRunningTurn) {
      return;
    }
    const batch = openRows;
    openRows = [];
    openRowBytes = 0;
    projectBatch(
      batch,
      INITIAL_TURN_BOUNDARY_STATE,
      finalErrorCutoffStep,
      closeTrailingRunningTurn,
    );
  };

  const finishPrefixTurn = (nextUserStepIndex: number | undefined) => {
    if (currentAcc.messageCount === 0 && openRows.length === 0) return;
    flushOpen(nextUserStepIndex, true);
    if (currentAcc.messageCount > 0) {
      const terminalType = mapTerminalRangeStatus(currentAcc.status);
      const isTerminal =
        terminalType !== undefined &&
        (terminalType === 'turn.failed' ||
          terminalType === 'turn.interrupted' ||
          currentAcc.hasNonUserOutput ||
          currentAcc.completedAt !== undefined);
      prefixRangeCount += 1;
      prefixTailId = currentAcc.turnId;
      const num = parseTurnNumber(currentAcc.turnId);
      if (num !== undefined && num > prefixHighestTurnNumber) prefixHighestTurnNumber = num;
      if (isTerminal) {
        prefixLastTerminal = { turnId: currentAcc.turnId, type: terminalType };
      }
    }
    currentMeta = undefined;
  };

  const processLine = (
    rawLine: Buffer,
  ):
    | { ok: true }
    | { ok: false; kind: 'corrupt'; error: unknown }
    | { ok: false; kind: 'budget_exceeded'; reason: 'open_rows_limit'; bytes: number } => {
    const trimmedEnd =
      rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
        ? rawLine.length - 1
        : rawLine.length;
    const text = rawLine.subarray(0, trimmedEnd).toString('utf8').trim();
    if (!text) return { ok: true };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return { ok: false, kind: 'corrupt', error };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, kind: 'corrupt', error: new SyntaxError('Non-object JSONL record') };
    }
    const row = parsed as RawTranscriptRow;
    const beforeState = boundaryState;
    const decision = advanceTurnBoundary(beforeState, row);
    boundaryState = decision.next;

    if (decision.boundary !== undefined) {
      const nextStepIndex =
        typeof row.step_index === 'number' ? row.step_index : rowOffset + openRows.length;
      finishPrefixTurn(typeof row.step_index === 'number' ? row.step_index : undefined);
      currentTurnId = `turn-${nextStepIndex}`;
      currentAcc = createTurnAccumulator(currentTurnId);
      projectBatch([row], beforeState);
      return { ok: true };
    }

    if (row.type === 'GENERIC' && openRows.length > 0) {
      const nextOpenBytes = openRowBytes + rawLine.length;
      if (
        openRows.length >= WATERMARK_MAX_OPEN_ROWS ||
        nextOpenBytes > WATERMARK_MAX_OPEN_ROW_BYTES
      ) {
        openRows = [];
        openRowBytes = 0;
        return {
          ok: false,
          kind: 'budget_exceeded',
          reason: 'open_rows_limit',
          bytes: nextOpenBytes,
        };
      }
      openRows.push(row);
      openRowBytes = nextOpenBytes;
      return { ok: true };
    }

    if (openRows.length > 0) flushOpen();
    if (isPlannerWithToolCalls(row)) {
      if (rawLine.length > WATERMARK_MAX_OPEN_ROW_BYTES) {
        return {
          ok: false,
          kind: 'budget_exceeded',
          reason: 'open_rows_limit',
          bytes: rawLine.length,
        };
      }
      openRows.push(row);
      openRowBytes = rawLine.length;
    } else {
      projectBatch([row], beforeState);
    }
    return { ok: true };
  };

  let pos = 0;
  let carryChunks: Buffer[] = [];
  let carryBytes = 0;
  while (pos < size) {
    const toRead = Math.min(chunkSize, size - pos);
    const { bytesRead } = await handle.read(readBuf, 0, toRead, pos);
    if (bytesRead === 0) break;
    pos += bytesRead;
    const slice = readBuf.subarray(0, bytesRead);
    let cursor = 0;
    while (cursor < slice.length) {
      const nl = slice.indexOf(0x0a, cursor);
      if (nl === -1) break;
      const segLen = nl - cursor;
      let lineBuf: Buffer;
      if (carryChunks.length > 0) {
        const totalBytes = carryBytes + segLen;
        if (totalBytes > WATERMARK_STREAM_MAX_LINE_BYTES) {
          carryChunks = [];
          carryBytes = 0;
          return { kind: 'budget_exceeded', reason: 'line_limit', bytes: totalBytes };
        }
        lineBuf =
          segLen > 0
            ? Buffer.concat([...carryChunks, slice.subarray(cursor, nl)], totalBytes)
            : Buffer.concat(carryChunks, totalBytes);
        carryChunks = [];
        carryBytes = 0;
      } else {
        if (segLen > WATERMARK_STREAM_MAX_LINE_BYTES) {
          return { kind: 'budget_exceeded', reason: 'line_limit', bytes: segLen };
        }
        lineBuf = slice.subarray(cursor, nl);
      }
      const res = processLine(lineBuf);
      if (!res.ok) {
        carryChunks = [];
        carryBytes = 0;
        return res.kind === 'corrupt'
          ? { kind: 'corrupt', error: res.error }
          : { kind: 'budget_exceeded', reason: res.reason, bytes: res.bytes };
      }
      cursor = nl + 1;
    }
    if (cursor < slice.length) {
      const tailLen = slice.length - cursor;
      const nextCarryBytes = carryBytes + tailLen;
      if (nextCarryBytes > WATERMARK_STREAM_MAX_LINE_BYTES) {
        carryChunks = [];
        carryBytes = 0;
        return { kind: 'budget_exceeded', reason: 'line_limit', bytes: nextCarryBytes };
      }
      carryChunks.push(Buffer.from(slice.subarray(cursor)));
      carryBytes = nextCarryBytes;
    }
    await syncBudget(carryBytes + openRowBytes);
  }
  if (carryBytes > 0) {
    const finalLine =
      carryChunks.length === 1 ? carryChunks[0] : Buffer.concat(carryChunks, carryBytes);
    carryChunks = [];
    carryBytes = 0;
    const res = processLine(finalLine);
    if (!res.ok) {
      return res.kind === 'corrupt'
        ? { kind: 'corrupt', error: res.error }
        : { kind: 'budget_exceeded', reason: res.reason, bytes: res.bytes };
    }
  }

  flushOpen(Number.POSITIVE_INFINITY, false);

  let trailingTurn: PersistedTurnFacts | undefined;
  if (currentAcc.messageCount > 0) {
    const terminalType = mapTerminalRangeStatus(currentAcc.status);
    const hasTerminalEvidence =
      terminalType !== undefined &&
      !(terminalType === 'turn.completed' && currentAcc.hasTrailingRunningTool) &&
      (terminalType === 'turn.failed' ||
        terminalType === 'turn.interrupted' ||
        currentAcc.hasNonUserOutput ||
        currentAcc.completedAt !== undefined);
    const revision = trackTrailingRevision
      ? currentAcc.hashesByStatus.get(currentAcc.status)?.copy().digest('base64url')
      : undefined;
    trailingTurn = {
      id: currentAcc.turnId,
      status: currentAcc.status,
      hasTerminalEvidence,
      hasSettledFinalAnswer: currentAcc.status === 'completed' && currentAcc.hasSettledFinalAnswer,
      ...(terminalType && { terminalType }),
      ...(revision !== undefined && { revision }),
      messageCount: currentAcc.messageCount,
    };
  }

  const samples = await captureBoundarySamples(handle, size);
  return {
    kind: 'ok',
    record: {
      version: WATERMARK_PARSER_VERSION,
      profile,
      nativeId,
      dev: info.dev.toString(),
      ino: info.ino.toString(),
      size,
      mtimeNs: info.mtimeNs.toString(),
      ctimeNs: info.ctimeNs.toString(),
      errorsRevision,
      headSampleHex: samples.headSample.toString('hex'),
      tailSampleHex: samples.tailSample.toString('hex'),
      isFullTranscript: true,
      prefixRangeCount,
      prefixHighestTurnNumber,
      ...(prefixTailId !== undefined && { prefixTailId }),
      ...(prefixLastTerminal && { prefixLastTerminal }),
      ...(trailingTurn && { trailingTurn }),
    },
  };
}
